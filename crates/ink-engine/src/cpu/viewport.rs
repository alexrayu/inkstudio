//! CPU viewport compositor for the compatibility backend (PCs without a usable DX12 GPU).
//!
//! Pipeline per frame:
//! 1. Pick the tile LOD for the current zoom (same `select_lod_for_zoom` as the GPU path), so a
//!    zoomed-out 20 000 px canvas reads a handful of coarse tiles instead of every LOD-0 tile.
//! 2. For every visible LOD tile, build (or reuse) a premultiplied BGRA8 "flattened" tile of the
//!    whole visible layer stack. Each cached tile remembers the versions of the source tiles it was
//!    built from, so only tiles whose pixels or layer properties changed are rebuilt.
//!    Coarse (LOD ≥ 1) layer tiles are cached too and updated per changed LOD-0 child only.
//! 3. Resample the flattened tiles into the BGRA8 viewport buffer (pan / zoom / rotate / flip)
//!    with Rayon, re-rendering only the screen rect of changed tiles when the camera is unchanged.
//!
//! Layer stack semantics follow `io::compositor_cpu::composite_document_full_rgba` (the export
//! compositor), so what the user sees in compatibility mode is what gets exported.

use crate::collab::CpuRemoteDraftManager;
use crate::compositor::select_lod_for_zoom;
use crate::document::Document;
use crate::io::compositor_cpu::{apply_layer_color_tint_tile, extract_layer_tint, mul_div255};
use crate::io::layer_steps::{apply_mask, draw_layers, layer_steps, LayerPixels, LayerStep};
use crate::memory::ScratchBackend;
use crate::tiles::{
    SparseLayerGrid, TileCoord, TileData, TileStorage, BYTES_32BIT, MAX_TILE_LOD,
    TILE_SIZE,
};
use crate::types::CameraState;
use rayon::prelude::*;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

const TS: usize = TILE_SIZE;
const TPX: usize = TS * TS;

static NEXT_CONTENT_VER: AtomicU64 = AtomicU64::new(1);

#[inline]
fn next_content_ver() -> u64 {
    NEXT_CONTENT_VER.fetch_add(1, Ordering::Relaxed)
}

/// Half-open pixel rectangle `[x0, x1) × [y0, y1)` in viewport physical pixels.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PxRect {
    pub x0: u32,
    pub y0: u32,
    pub x1: u32,
    pub y1: u32,
}

impl PxRect {
    pub const fn new(x0: u32, y0: u32, x1: u32, y1: u32) -> Self {
        Self { x0, y0, x1, y1 }
    }

    pub const fn full(w: u32, h: u32) -> Self {
        Self::new(0, 0, w, h)
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.x1 <= self.x0 || self.y1 <= self.y0
    }

    #[inline]
    pub fn width(&self) -> u32 {
        self.x1.saturating_sub(self.x0)
    }

    #[inline]
    pub fn height(&self) -> u32 {
        self.y1.saturating_sub(self.y0)
    }

    pub fn union(self, other: Self) -> Self {
        if self.is_empty() {
            return other;
        }
        if other.is_empty() {
            return self;
        }
        Self::new(
            self.x0.min(other.x0),
            self.y0.min(other.y0),
            self.x1.max(other.x1),
            self.y1.max(other.y1),
        )
    }

    pub fn union_opt(a: Option<Self>, b: Option<Self>) -> Option<Self> {
        match (a, b) {
            (Some(a), Some(b)) => Some(a.union(b)),
            (a, None) => a,
            (None, b) => b,
        }
    }

    /// Clamps a float rect (`min_x, min_y, max_x, max_y`) to `[0, w) × [0, h)`.
    pub fn from_f32_clamped(min_x: f32, min_y: f32, max_x: f32, max_y: f32, w: u32, h: u32) -> Self {
        let cl = |v: f32, hi: u32| -> u32 {
            if !v.is_finite() || v <= 0.0 {
                0
            } else {
                (v as u32).min(hi)
            }
        };
        Self::new(
            cl(min_x.floor(), w),
            cl(min_y.floor(), h),
            cl(max_x.ceil(), w),
            cl(max_y.ceil(), h),
        )
    }
}

/// Resampling quality: `Fast` (nearest texel) while the camera is moving, `Smooth` (bilinear)
/// once it settles.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SampleQuality {
    Fast,
    Smooth,
}

/// Everything that maps document pixels to viewport pixels plus the artboard background.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CpuViewParams {
    pub camera: CameraState,
    pub width_px: u32,
    pub height_px: u32,
    pub dpr: f32,
    pub show_checkerboard: bool,
    /// sRGB matte (outside the artboard) as `[r, g, b]` bytes.
    pub matte_rgb: [u8; 3],
    pub quality: SampleQuality,
}

/// What the last `render` call did.
#[derive(Clone, Copy, Debug, Default)]
pub struct CpuFrameStats {
    pub lod: u8,
    pub full_redraw: bool,
    pub rebuilt_flat_tiles: u32,
    pub rebuilt_layer_lod_tiles: u32,
    pub visible_tiles: u32,
    /// Viewport rect that changed (`None` = nothing to present).
    pub dirty: Option<PxRect>,
}

/// Doc→viewport affine mapping (doc = origin + sx * ax + sy * bx for viewport pixel centers).
#[derive(Clone, Copy, Debug)]
pub(super) struct ViewMapping {
    pub(super) origin: (f32, f32),
    pub(super) dx: (f32, f32),
    pub(super) dy: (f32, f32),
    /// Inverse: viewport phys = inv_origin + doc_x * inv_dx + doc_y * inv_dy.
    inv_origin: (f32, f32),
    inv_dx: (f32, f32),
    inv_dy: (f32, f32),
}

impl ViewMapping {
    pub(super) fn new(cam: &CameraState, doc_w: f32, doc_h: f32, dpr: f32) -> Self {
        let dpr = if dpr.is_finite() && dpr > 0.05 { dpr } else { 1.0 };
        let zoom = cam.zoom.max(crate::camera::MIN_ZOOM);
        let (s, c) = cam.rotation.to_radians().sin_cos();
        let fx = if cam.flip_x { -1.0 } else { 1.0 };
        let fy = if cam.flip_y { -1.0 } else { 1.0 };
        // css = (phys + 0.5) / dpr ; r = css - pan ; unrot = R(-θ) r ; doc = center + f * unrot / zoom
        let k = 1.0 / (zoom * dpr);
        let dx = (fx * c * k, -fy * s * k);
        let dy = (fx * s * k, fy * c * k);
        let r0x = 0.5 / dpr - cam.pan_x;
        let r0y = 0.5 / dpr - cam.pan_y;
        let origin = (
            doc_w * 0.5 + fx * (r0x * c + r0y * s) / zoom,
            doc_h * 0.5 + fy * (-r0x * s + r0y * c) / zoom,
        );
        // Forward (doc → phys pixel centers): phys = (pan + R(θ) * zoom * f*(doc - center)) * dpr - 0.5
        let z = zoom * dpr;
        let inv_dx = (fx * c * z, fx * s * z);
        let inv_dy = (-fy * s * z, fy * c * z);
        let ccx = -doc_w * 0.5;
        let ccy = -doc_h * 0.5;
        let inv_origin = (
            cam.pan_x * dpr + ccx * inv_dx.0 + ccy * inv_dy.0 - 0.5,
            cam.pan_y * dpr + ccx * inv_dx.1 + ccy * inv_dy.1 - 0.5,
        );
        Self {
            origin,
            dx,
            dy,
            inv_origin,
            inv_dx,
            inv_dy,
        }
    }

    #[inline]
    fn doc_to_phys(&self, x: f32, y: f32) -> (f32, f32) {
        (
            self.inv_origin.0 + x * self.inv_dx.0 + y * self.inv_dy.0,
            self.inv_origin.1 + x * self.inv_dx.1 + y * self.inv_dy.1,
        )
    }

    #[inline]
    pub(super) fn phys_to_doc(&self, px: f32, py: f32) -> (f32, f32) {
        (
            self.origin.0 + px * self.dx.0 + py * self.dy.0,
            self.origin.1 + px * self.dx.1 + py * self.dy.1,
        )
    }

    /// Viewport-pixel AABB of a document rect.
    pub(super) fn doc_rect_to_phys(&self, x0: f32, y0: f32, x1: f32, y1: f32, w: u32, h: u32) -> PxRect {
        let pts = [
            self.doc_to_phys(x0, y0),
            self.doc_to_phys(x1, y0),
            self.doc_to_phys(x0, y1),
            self.doc_to_phys(x1, y1),
        ];
        let mut min_x = f32::MAX;
        let mut min_y = f32::MAX;
        let mut max_x = f32::MIN;
        let mut max_y = f32::MIN;
        for (px, py) in pts {
            min_x = min_x.min(px);
            min_y = min_y.min(py);
            max_x = max_x.max(px);
            max_y = max_y.max(py);
        }
        // +-2 px pad covers bilinear footprints and pixel-center rounding.
        PxRect::from_f32_clamped(min_x - 2.0, min_y - 2.0, max_x + 3.0, max_y + 3.0, w, h)
    }
}

/// Document rect visible in the viewport (rounded out, clamped to the document).
pub fn visible_doc_rect(params: &CpuViewParams, doc_w: u32, doc_h: u32) -> crate::tiles::RectI32 {
    let m = ViewMapping::new(&params.camera, doc_w as f32, doc_h as f32, params.dpr);
    let (w, h) = (params.width_px as f32, params.height_px as f32);
    let pts = [
        m.phys_to_doc(-1.0, -1.0),
        m.phys_to_doc(w, -1.0),
        m.phys_to_doc(-1.0, h),
        m.phys_to_doc(w, h),
    ];
    let (mut x0, mut y0, mut x1, mut y1) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
    for (x, y) in pts {
        x0 = x0.min(x);
        y0 = y0.min(y);
        x1 = x1.max(x);
        y1 = y1.max(y);
    }
    let doc = crate::tiles::RectI32::new(0, 0, doc_w, doc_h);
    if !(x0.is_finite() && y0.is_finite() && x1.is_finite() && y1.is_finite()) {
        return doc;
    }
    let (ix0, iy0) = (x0.floor() as i32 - 1, y0.floor() as i32 - 1);
    let (ix1, iy1) = (x1.ceil() as i32 + 1, y1.ceil() as i32 + 1);
    crate::tiles::RectI32::new(ix0, iy0, (ix1 - ix0).max(0) as u32, (iy1 - iy0).max(0) as u32)
        .intersect(doc)
}

/// One contributing entry of the bottom-to-top layer stack.
struct StackEntry {
    doc_layer_index: usize,
    key: u32,
    /// False for folders and adjustment layers, only their mask is read.
    has_color: bool,
    tint: Option<([u8; 4], [u8; 4])>,
    mask: bool,
    mask_default: u8,
}

/// The layers whose tiles are read, and the order in which they are drawn.
struct Stack {
    entries: Vec<StackEntry>,
    /// Position in `entries` by position in `Document::layers`.
    entry_of_layer: Vec<usize>,
    steps: Vec<LayerStep>,
}

/// Coarse (LOD ≥ 1) cached copy of one layer's color or mask tile.
struct LodLayerTile {
    /// Version of every LOD-0 child (row-major, `4^lod` entries; 0 = absent).
    child_versions: Box<[u64]>,
    /// Bumped whenever `data` changes.
    content_ver: u64,
    /// Straight RGBA8 (color) or 8-bit (mask) pixels; `None` = fully transparent / default.
    data: Option<Box<[u8]>>,
    last_used: u64,
}

impl LodLayerTile {
    fn bytes(&self) -> usize {
        self.data.as_ref().map_or(0, |d| d.len()) + self.child_versions.len() * 8 + 64
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
struct LodKey {
    layer: u32,
    is_mask: bool,
    lod: u8,
    tx: i32,
    ty: i32,
}

struct FlatTile {
    key: u64,
    /// Premultiplied BGRA8 (`0xAARRGGBB`), `None` when the whole stack is transparent here.
    data: Option<Box<[u32]>>,
    last_used: u64,
}

/// Caches + state of the CPU viewport compositor. Owns the rendered BGRA8 canvas buffer.
pub struct CpuViewportRenderer {
    flat: HashMap<(u8, i32, i32), FlatTile>,
    lod_tiles: HashMap<LodKey, LodLayerTile>,
    layer_keys: HashMap<String, u32>,
    frame_counter: u64,
    /// Rendered canvas (`0xAARRGGBB`, opaque) for the current viewport size.
    pub canvas: Vec<u32>,
    pub width: u32,
    pub height: u32,
    last_view: Option<(CpuViewParams, u32, u32, usize)>,
    last_lod: u8,
    pub cache_budget_bytes: usize,
}

impl Default for CpuViewportRenderer {
    fn default() -> Self {
        Self::new()
    }
}

/// Tiles of the flattened stack needed by one frame.
struct VisibleTiles {
    lod: u8,
    tx0: i32,
    ty0: i32,
    cols: i32,
    rows: i32,
}

impl CpuViewportRenderer {
    pub fn new() -> Self {
        Self {
            flat: HashMap::new(),
            lod_tiles: HashMap::new(),
            layer_keys: HashMap::new(),
            frame_counter: 0,
            canvas: Vec::new(),
            width: 0,
            height: 0,
            last_view: None,
            last_lod: 0,
            cache_budget_bytes: 160 * 1024 * 1024,
        }
    }

    /// Drops every cached tile (memory trim / document closed). The next frame rebuilds.
    pub fn clear_caches(&mut self) {
        self.flat.clear();
        self.lod_tiles.clear();
        self.layer_keys.clear();
        self.last_view = None;
    }

    /// Forces the next `render` to redraw the whole viewport.
    pub fn invalidate_view(&mut self) {
        self.last_view = None;
    }

    pub fn cache_bytes(&self) -> usize {
        let flat: usize = self
            .flat
            .values()
            .map(|t| t.data.as_ref().map_or(0, |d| d.len() * 4) + 64)
            .sum();
        let lod: usize = self.lod_tiles.values().map(LodLayerTile::bytes).sum();
        flat + lod + self.canvas.len() * 4
    }

    pub fn last_lod(&self) -> u8 {
        self.last_lod
    }

    fn layer_key(&mut self, doc_id: &str, layer_id: &str) -> u32 {
        let mut k = String::with_capacity(doc_id.len() + layer_id.len() + 1);
        k.push_str(doc_id);
        k.push('\u{1}');
        k.push_str(layer_id);
        let next = self.layer_keys.len() as u32 + 1;
        *self.layer_keys.entry(k).or_insert(next)
    }

    /// Builds the bottom-to-top stack of layers that can contribute pixels (export semantics).
    fn build_stack(&mut self, doc: &Document, drafts: Option<&CpuRemoteDraftManager>) -> Stack {
        // An empty layer still contributes while a collaborator's live stroke is on it.
        let steps = layer_steps(doc, &|layer| {
            !layer.grid.tiles.is_empty() || drafts.is_some_and(|d| d.layer_has_drafts(&layer.meta.id))
        }, false);
        let mut entries = Vec::with_capacity(steps.len());
        let mut entry_of_layer = vec![0; doc.layers.len()];
        for step in &steps {
            let (index, has_color) = match step {
                LayerStep::Layer { index, .. } => (*index, true),
                LayerStep::Adjust { index, .. } | LayerStep::Close { mask: Some(index), .. } => (*index, false),
                _ => continue,
            };
            let layer = &doc.layers[index];
            entry_of_layer[index] = entries.len();
            entries.push(StackEntry {
                doc_layer_index: index,
                key: self.layer_key(&doc.id, &layer.meta.id),
                has_color,
                tint: extract_layer_tint(layer).filter(|_| has_color),
                mask: layer.grid.has_mask && layer.meta.mask_enabled.unwrap_or(true),
                mask_default: layer.grid.mask_default_value,
            });
        }
        Stack { entries, entry_of_layer, steps }
    }

    fn stack_signature(doc: &Document, stack: &Stack) -> u64 {
        let mut h = Fnv::new();
        h.u64(doc.dimensions.width as u64);
        h.u64(doc.dimensions.height as u64);
        for step in &stack.steps {
            let (kind, paint) = match step {
                LayerStep::Open | LayerStep::FrameStart { .. } | LayerStep::FrameEnd { .. } => (0, None),
                LayerStep::Layer { paint, .. } => (1, Some(paint)),
                LayerStep::Adjust { index, paint, .. } => {
                    if let Some(ref v) = doc.layers[*index].meta.adjustment_data {
                        h.bytes(v.to_string().as_bytes());
                    }
                    (2, Some(paint))
                }
                LayerStep::Close { mask, paint } => (3 + u64::from(mask.is_some()), Some(paint)),
            };
            h.u64(kind);
            if let Some(paint) = paint {
                h.u64(paint.opacity.to_bits() as u64);
                h.u64(paint.blend as u64);
                h.u64(u64::from(paint.atop));
            }
        }
        for e in &stack.entries {
            let layer = &doc.layers[e.doc_layer_index];
            h.u64(e.key as u64);
            h.u64(u64::from(e.mask));
            h.u64(e.mask_default as u64);
            h.u64(layer.grid.format as u64);
            h.u64(layer.meta.mono_threshold.unwrap_or(128) as u64);
            if let Some((p, s)) = e.tint {
                h.u64(u32::from_le_bytes(p) as u64);
                h.u64(u32::from_le_bytes(s) as u64);
            }
        }
        h.finish()
    }

    /// Renders the active document into `self.canvas`. Returns the rect that changed.
    pub fn render(
        &mut self,
        doc: Option<&Document>,
        scratch: Option<&dyn ScratchBackend>,
        params: &CpuViewParams,
    ) -> CpuFrameStats {
        self.render_with_drafts(doc, scratch, params, None)
    }

    /// [`Self::render`] plus collaborators' live strokes composited on their layers.
    pub fn render_with_drafts(
        &mut self,
        doc: Option<&Document>,
        scratch: Option<&dyn ScratchBackend>,
        params: &CpuViewParams,
        drafts: Option<&CpuRemoteDraftManager>,
    ) -> CpuFrameStats {
        self.frame_counter = self.frame_counter.wrapping_add(1);
        let frame = self.frame_counter;
        let (w, h) = (params.width_px.max(1), params.height_px.max(1));
        let mut stats = CpuFrameStats::default();
        if self.width != w || self.height != h || self.canvas.len() != (w as usize) * (h as usize) {
            self.width = w;
            self.height = h;
            self.canvas = vec![0xFF00_0000; (w as usize) * (h as usize)];
            self.last_view = None;
        }

        let Some(doc) = doc else {
            let matte = pack_opaque(params.matte_rgb);
            self.canvas.fill(matte);
            self.last_view = None;
            stats.full_redraw = true;
            stats.dirty = Some(PxRect::full(w, h));
            return stats;
        };

        let doc_w = doc.dimensions.width.max(1);
        let doc_h = doc.dimensions.height.max(1);
        let doc_ident = doc_identity(doc);
        let full = match self.last_view {
            Some((p, lw, lh, ident)) => p != *params || lw != doc_w || lh != doc_h || ident != doc_ident,
            None => true,
        };

        let mapping = ViewMapping::new(&params.camera, doc_w as f32, doc_h as f32, params.dpr);
        let lod = select_lod_for_zoom(params.camera.zoom * params.dpr.max(0.05)).min(MAX_TILE_LOD);
        stats.lod = lod;
        self.last_lod = lod;

        let vis = visible_tiles(&mapping, w, h, doc_w, doc_h, lod);
        let stack = self.build_stack(doc, drafts);
        let sig = Self::stack_signature(doc, &stack);

        // --- 1. Coarse layer tiles (LOD >= 1): validate per LOD-0 child, rebuild changed quadrants.
        if lod > 0 {
            let mut work: Vec<(LodKey, Option<LodLayerTile>, usize, u8)> = Vec::new();
            for ty in vis.ty0..vis.ty0 + vis.rows {
                for tx in vis.tx0..vis.tx0 + vis.cols {
                    for e in &stack.entries {
                        let layer = &doc.layers[e.doc_layer_index];
                        if e.has_color {
                            let k = LodKey {
                                layer: e.key,
                                is_mask: false,
                                lod,
                                tx,
                                ty,
                            };
                            let prev = self.lod_tiles.remove(&k);
                            work.push((k, prev, e.doc_layer_index, layer.meta.mono_threshold.unwrap_or(128)));
                        }
                        if e.mask {
                            let k = LodKey {
                                layer: e.key,
                                is_mask: true,
                                lod,
                                tx,
                                ty,
                            };
                            let prev = self.lod_tiles.remove(&k);
                            work.push((k, prev, e.doc_layer_index, e.mask_default));
                        }
                    }
                }
            }
            let rebuilt = AtomicU64::new(0);
            let results: Vec<(LodKey, LodLayerTile)> = work
                .into_par_iter()
                .map(|(k, prev, li, extra)| {
                    let grid = &doc.layers[li].grid;
                    let (tile, changed) = update_lod_tile(grid, k, prev, extra, scratch);
                    if changed {
                        rebuilt.fetch_add(1, Ordering::Relaxed);
                    }
                    (k, tile)
                })
                .collect();
            stats.rebuilt_layer_lod_tiles = rebuilt.load(Ordering::Relaxed) as u32;
            for (k, mut t) in results {
                t.last_used = frame;
                self.lod_tiles.insert(k, t);
            }
        }

        // --- 2. Flattened stack tiles: rebuild the ones whose source versions changed.
        let mut to_build: Vec<(i32, i32, u64)> = Vec::new();
        for ty in vis.ty0..vis.ty0 + vis.rows {
            for tx in vis.tx0..vis.tx0 + vis.cols {
                let mut key = self.flat_key(doc, &stack, sig, lod, tx, ty);
                if let Some(d) = drafts {
                    let v = d.region_version(lod, tx, ty);
                    if v != 0 {
                        key = key.wrapping_mul(0x0000_0100_0000_01b3) ^ v;
                    }
                }
                match self.flat.get_mut(&(lod, tx, ty)) {
                    Some(ft) if ft.key == key => ft.last_used = frame,
                    _ => to_build.push((tx, ty, key)),
                }
            }
        }
        stats.visible_tiles = (vis.cols.max(0) * vis.rows.max(0)) as u32;
        stats.rebuilt_flat_tiles = to_build.len() as u32;
        if !to_build.is_empty() {
            let lod_tiles = &self.lod_tiles;
            let built: Vec<(i32, i32, u64, Option<Box<[u32]>>)> = to_build
                .par_iter()
                .map(|&(tx, ty, key)| {
                    let data = build_flat_tile(doc, &stack, lod_tiles, lod, tx, ty, scratch, drafts);
                    (tx, ty, key, data)
                })
                .collect();
            for (tx, ty, key, data) in built {
                self.flat.insert(
                    (lod, tx, ty),
                    FlatTile {
                        key,
                        data,
                        last_used: frame,
                    },
                );
            }
        }

        // --- 3. Decide what to redraw.
        let dirty = if full {
            Some(PxRect::full(w, h))
        } else {
            let span = (TS as f32) * (1u32 << lod) as f32;
            let mut r: Option<PxRect> = None;
            for &(tx, ty, _) in &to_build {
                let x0 = tx as f32 * span;
                let y0 = ty as f32 * span;
                let pr = mapping.doc_rect_to_phys(x0, y0, x0 + span, y0 + span, w, h);
                if !pr.is_empty() {
                    r = PxRect::union_opt(r, Some(pr));
                }
            }
            r
        };
        stats.full_redraw = full;
        stats.dirty = dirty;

        if let Some(rect) = dirty {
            let grid = TileGrid::new(&self.flat, &vis);
            render_rect(
                &mut self.canvas,
                w,
                rect,
                &mapping,
                &grid,
                doc_w,
                doc_h,
                params,
            );
        }
        self.last_view = Some((*params, doc_w, doc_h, doc_ident));
        self.evict_if_over_budget(frame, stats.visible_tiles as usize);
        stats
    }

    fn flat_key(&self, doc: &Document, stack: &Stack, sig: u64, lod: u8, tx: i32, ty: i32) -> u64 {
        let mut h = Fnv::new();
        h.u64(sig);
        h.u64(lod as u64);
        h.u64(tx as u32 as u64 | ((ty as u32 as u64) << 32));
        let c = TileCoord::new(tx, ty);
        for e in &stack.entries {
            let grid = &doc.layers[e.doc_layer_index].grid;
            if lod == 0 {
                if e.has_color {
                    h.u64(grid.tiles.get(&c).map_or(0, |t| t.version));
                }
                if e.mask {
                    h.u64(grid.mask_tiles.get(&c).map_or(0, |t| t.version));
                }
            } else {
                if e.has_color {
                    let k = LodKey {
                        layer: e.key,
                        is_mask: false,
                        lod,
                        tx,
                        ty,
                    };
                    h.u64(self.lod_tiles.get(&k).map_or(0, |t| t.content_ver));
                }
                if e.mask {
                    let k = LodKey {
                        layer: e.key,
                        is_mask: true,
                        lod,
                        tx,
                        ty,
                    };
                    h.u64(self.lod_tiles.get(&k).map_or(0, |t| t.content_ver));
                }
            }
        }
        h.finish()
    }

    /// Evicts least-recently-used cached tiles (never ones used by the current frame) once the
    /// caches exceed their budget (at least 3× the tiles one frame needs, so panning stays warm).
    fn evict_if_over_budget(&mut self, frame: u64, visible_tiles: usize) {
        let min_budget = visible_tiles.saturating_mul(3).saturating_mul(BYTES_32BIT * 2);
        let budget = self.cache_budget_bytes.max(min_budget);
        let mut total = self.cache_bytes();
        if total <= budget {
            return;
        }
        let mut items: Vec<(u64, bool, usize, (u8, i32, i32), Option<LodKey>)> = Vec::new();
        for (k, t) in &self.flat {
            if t.last_used != frame {
                let b = t.data.as_ref().map_or(0, |d| d.len() * 4) + 64;
                items.push((t.last_used, true, b, *k, None));
            }
        }
        for (k, t) in &self.lod_tiles {
            if t.last_used != frame {
                items.push((t.last_used, false, t.bytes(), (0, 0, 0), Some(*k)));
            }
        }
        items.sort_by_key(|i| i.0);
        for (_, is_flat, bytes, fk, lk) in items {
            if total <= budget {
                break;
            }
            if is_flat {
                self.flat.remove(&fk);
            } else if let Some(lk) = lk {
                self.lod_tiles.remove(&lk);
            }
            total = total.saturating_sub(bytes);
        }
    }
}

/// Cheap identity of the active document (pointer + id) so switching tabs redraws everything.
fn doc_identity(doc: &Document) -> usize {
    let mut h = Fnv::new();
    h.bytes(doc.id.as_bytes());
    h.finish() as usize
}

fn visible_tiles(m: &ViewMapping, w: u32, h: u32, doc_w: u32, doc_h: u32, lod: u8) -> VisibleTiles {
    let corners = [
        m.phys_to_doc(-1.0, -1.0),
        m.phys_to_doc(w as f32 + 1.0, -1.0),
        m.phys_to_doc(-1.0, h as f32 + 1.0),
        m.phys_to_doc(w as f32 + 1.0, h as f32 + 1.0),
    ];
    let mut min_x = f32::MAX;
    let mut min_y = f32::MAX;
    let mut max_x = f32::MIN;
    let mut max_y = f32::MIN;
    for (x, y) in corners {
        min_x = min_x.min(x);
        min_y = min_y.min(y);
        max_x = max_x.max(x);
        max_y = max_y.max(y);
    }
    let min_x = min_x.max(0.0);
    let min_y = min_y.max(0.0);
    let max_x = max_x.min(doc_w as f32);
    let max_y = max_y.min(doc_h as f32);
    let span = (TS as f32) * (1u32 << lod) as f32;
    if !(max_x > min_x && max_y > min_y) {
        return VisibleTiles {
            lod,
            tx0: 0,
            ty0: 0,
            cols: 0,
            rows: 0,
        };
    }
    let tx0 = (min_x / span).floor() as i32;
    let ty0 = (min_y / span).floor() as i32;
    let tx1 = ((max_x / span).ceil() as i32).max(tx0 + 1);
    let ty1 = ((max_y / span).ceil() as i32).max(ty0 + 1);
    VisibleTiles {
        lod,
        tx0,
        ty0,
        cols: tx1 - tx0,
        rows: ty1 - ty0,
    }
}

// ---------------------------------------------------------------------------------------------
// Coarse layer tiles
// ---------------------------------------------------------------------------------------------

fn child_versions(grid: &SparseLayerGrid, k: LodKey) -> Box<[u64]> {
    let n = 1i32 << k.lod;
    let base_x = k.tx * n;
    let base_y = k.ty * n;
    let map = if k.is_mask {
        &grid.mask_tiles
    } else {
        &grid.tiles
    };
    let mut v = Vec::with_capacity((n * n) as usize);
    for cy in 0..n {
        for cx in 0..n {
            v.push(
                map.get(&TileCoord::new(base_x + cx, base_y + cy))
                    .map_or(0, |t| t.version),
            );
        }
    }
    v.into_boxed_slice()
}

/// Brings one cached coarse layer tile up to date. Returns `(tile, changed)`.
/// `extra` = mono threshold (color) or mask default value (mask).
fn update_lod_tile(
    grid: &SparseLayerGrid,
    k: LodKey,
    prev: Option<LodLayerTile>,
    extra: u8,
    scratch: Option<&dyn ScratchBackend>,
) -> (LodLayerTile, bool) {
    let versions = child_versions(grid, k);
    let mut tile = match prev {
        Some(t) if t.child_versions == versions => return (t, false),
        Some(t) => t,
        None => LodLayerTile {
            child_versions: vec![u64::MAX; versions.len()].into_boxed_slice(),
            content_ver: 0,
            data: None,
            last_used: 0,
        },
    };
    let n = 1usize << k.lod;
    let px_bytes = if k.is_mask { 1 } else { 4 };
    let all_default = versions.iter().all(|&v| v == 0);
    if all_default && !k.is_mask {
        tile.data = None;
    } else {
        let data = tile.data.get_or_insert_with(|| {
            let fill = if k.is_mask { extra } else { 0 };
            vec![fill; TPX * px_bytes].into_boxed_slice()
        });
        let changed: Vec<usize> = (0..versions.len())
            .filter(|&i| versions[i] != tile.child_versions[i])
            .collect();
        let sub = TS / n;
        let band = sub * TS * px_bytes;
        // Quadrant rows are disjoint byte bands: update them in parallel.
        let mut by_row: Vec<Vec<usize>> = vec![Vec::new(); n];
        for i in changed {
            by_row[i / n].push(i % n);
        }
        let map = if k.is_mask {
            &grid.mask_tiles
        } else {
            &grid.tiles
        };
        let base_x = k.tx * n as i32;
        let base_y = k.ty * n as i32;
        let process = |(qy, band_buf): (usize, &mut [u8])| {
            let mut tmp: Vec<u8> = Vec::new();
            for &qx in &by_row[qy] {
                let src = map.get(&TileCoord::new(base_x + qx as i32, base_y + qy as i32));
                if k.is_mask {
                    downsample_mask_quadrant(src.map(|t| &**t), k.lod, qx, extra, band_buf, scratch, &mut tmp);
                } else {
                    downsample_color_quadrant(src.map(|t| &**t), k.lod, qx, band_buf, scratch, &mut tmp);
                }
            }
        };
        if k.lod >= 3 {
            data.par_chunks_mut(band).enumerate().for_each(process);
        } else {
            data.chunks_mut(band).enumerate().for_each(process);
        }
        if k.is_mask && all_default && extra == 255 {
            tile.data = None;
        }
    }
    tile.child_versions = versions;
    tile.content_ver = next_content_ver();
    (tile, true)
}

/// Box-filters one LOD-0 color tile into its `sub × sub` quadrant (premultiplied-weighted
/// average, straight output — same math as the GPU path's CPU LOD builder).
fn downsample_color_quadrant(
    src: Option<&TileData>,
    lod: u8,
    qx: usize,
    band: &mut [u8],
    scratch: Option<&dyn ScratchBackend>,
    tmp: &mut Vec<u8>,
) {
    let scale = 1usize << lod;
    let sub = TS / scale;
    let dx0 = qx * sub;
    let clear = |band: &mut [u8]| {
        for by in 0..sub {
            let off = (by * TS + dx0) * 4;
            band[off..off + sub * 4].fill(0);
        }
    };
    let Some(tile) = src else {
        clear(band);
        return;
    };
    if let TileStorage::SolidColor { rgba8, .. } = tile.storage {
        for by in 0..sub {
            let off = (by * TS + dx0) * 4;
            for px in band[off..off + sub * 4].chunks_exact_mut(4) {
                px.copy_from_slice(&rgba8);
            }
        }
        return;
    }
    let Ok(rgba) = tile.rgba8_for_upload(scratch, tmp) else {
        clear(band);
        return;
    };
    if rgba.len() < BYTES_32BIT {
        clear(band);
        return;
    }
    let area = (scale * scale) as u32;
    for by in 0..sub {
        let out_row = (by * TS + dx0) * 4;
        for bx in 0..sub {
            let (mut sr, mut sg, mut sb, mut sa) = (0u32, 0u32, 0u32, 0u32);
            for oy in 0..scale {
                let s_off = ((by * scale + oy) * TS + bx * scale) * 4;
                for p in rgba[s_off..s_off + scale * 4].chunks_exact(4) {
                    let a = u32::from(p[3]);
                    if a > 0 {
                        sr += u32::from(p[0]) * a;
                        sg += u32::from(p[1]) * a;
                        sb += u32::from(p[2]) * a;
                        sa += a;
                    }
                }
            }
            let d = out_row + bx * 4;
            if sa == 0 {
                band[d..d + 4].fill(0);
                continue;
            }
            let ha = sa / 2;
            band[d] = ((sr + ha) / sa).min(255) as u8;
            band[d + 1] = ((sg + ha) / sa).min(255) as u8;
            band[d + 2] = ((sb + ha) / sa).min(255) as u8;
            band[d + 3] = ((sa + area / 2) / area).min(255) as u8;
        }
    }
}

fn downsample_mask_quadrant(
    src: Option<&TileData>,
    lod: u8,
    qx: usize,
    default_value: u8,
    band: &mut [u8],
    scratch: Option<&dyn ScratchBackend>,
    _tmp: &mut Vec<u8>,
) {
    let scale = 1usize << lod;
    let sub = TS / scale;
    let dx0 = qx * sub;
    let fill = |band: &mut [u8], v: u8| {
        for by in 0..sub {
            let off = by * TS + dx0;
            band[off..off + sub].fill(v);
        }
    };
    let Some(tile) = src else {
        fill(band, default_value);
        return;
    };
    if let Some(px) = tile.solid_rgba8() {
        fill(band, px[0]);
        return;
    }
    let Ok(raw) = tile.materialize_raw(scratch) else {
        fill(band, default_value);
        return;
    };
    if raw.len() < TPX {
        fill(band, default_value);
        return;
    }
    let area = (scale * scale) as u32;
    for by in 0..sub {
        for bx in 0..sub {
            let mut s = 0u32;
            for oy in 0..scale {
                let off = (by * scale + oy) * TS + bx * scale;
                s += raw[off..off + scale].iter().map(|&v| u32::from(v)).sum::<u32>();
            }
            band[by * TS + dx0 + bx] = ((s + area / 2) / area).min(255) as u8;
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Flattened tiles
// ---------------------------------------------------------------------------------------------

/// The source tiles of `(lod, tx, ty)`.
struct TilePixels<'a> {
    doc: &'a Document,
    stack: &'a Stack,
    lod_tiles: &'a HashMap<LodKey, LodLayerTile>,
    lod: u8,
    tx: i32,
    ty: i32,
    scratch: Option<&'a dyn ScratchBackend>,
    drafts: Option<&'a CpuRemoteDraftManager>,
    tmp: Vec<u8>,
    mask_tmp: Vec<u8>,
    layer_buf: Vec<u8>,
}

impl<'a> TilePixels<'a> {
    fn entry(&self, index: usize) -> &'a StackEntry {
        &self.stack.entries[self.stack.entry_of_layer[index]]
    }

    fn lod_key(&self, layer: u32, is_mask: bool) -> LodKey {
        LodKey { layer, is_mask, lod: self.lod, tx: self.tx, ty: self.ty }
    }

    /// Mask for this tile (`None` = fully revealed).
    fn mask_tile(&mut self, e: &StackEntry) -> Option<&[u8]> {
        if !e.mask {
            return None;
        }
        if self.lod > 0 {
            let lod_tiles = self.lod_tiles;
            let tile = lod_tiles.get(&self.lod_key(e.key, true));
            if let Some(data) = tile.and_then(|t| t.data.as_deref()) {
                return Some(data);
            }
        } else {
            let coord = TileCoord::new(self.tx, self.ty);
            if let Some(t) = self.doc.layers[e.doc_layer_index].grid.mask_tiles.get(&coord) {
                if let Some(px) = t.solid_rgba8() {
                    self.mask_tmp.clear();
                    self.mask_tmp.resize(TPX, px[0]);
                } else {
                    self.mask_tmp = t.materialize_raw(self.scratch).unwrap_or_default();
                    self.mask_tmp.resize(TPX, e.mask_default);
                }
                return Some(&self.mask_tmp);
            }
        }
        if e.mask_default == 255 {
            return None;
        }
        self.mask_tmp.clear();
        self.mask_tmp.resize(TPX, e.mask_default);
        Some(&self.mask_tmp)
    }
}

impl LayerPixels for TilePixels<'_> {
    fn color(&mut self, index: usize, draw: &mut dyn FnMut(&[u8])) -> Result<(), String> {
        let e = self.entry(index);
        let layer = &self.doc.layers[index];
        let mut tmp = std::mem::take(&mut self.tmp);
        let mut layer_buf = std::mem::take(&mut self.layer_buf);
        let src: Option<&[u8]> = if self.lod == 0 {
            match layer.grid.tiles.get(&TileCoord::new(self.tx, self.ty)) {
                Some(t) => {
                    let thresh = layer.meta.mono_threshold.unwrap_or(128);
                    if thresh != 128 && t.format == crate::tiles::TileFormat::Monochrome1Bit {
                        tmp = t
                            .to_format_raw(crate::tiles::TileFormat::Color32Bit, thresh, false, self.scratch)
                            .unwrap_or_default();
                        Some(&tmp)
                    } else {
                        t.rgba8_for_upload(self.scratch, &mut tmp).ok()
                    }
                }
                None => None,
            }
        } else {
            self.lod_tiles.get(&self.lod_key(e.key, false)).and_then(|t| t.data.as_deref())
        };
        let src = src.filter(|s| s.len() >= BYTES_32BIT).map(|s| &s[..BYTES_32BIT]);

        // Collaborators' live strokes on this layer, composited into a copy of its tile
        // (over / atop when alpha-locked / destination-out for erasers) so the layer's mask,
        // clipping, blend mode and opacity apply to them like to committed pixels.
        let drafts = self.drafts.filter(|d| d.layer_has_drafts(&layer.meta.id));
        let mut in_buf = false;
        if src.is_some() || drafts.is_some() {
            if drafts.is_some() || e.tint.is_some() || e.mask {
                layer_buf.clear();
                layer_buf.extend_from_slice(src.unwrap_or_default());
                layer_buf.resize(BYTES_32BIT, 0);
                in_buf = true;
            }
        }
        let mut drawn = src.is_some();
        if let Some(d) = drafts {
            let locked = layer.meta.alpha_locked.unwrap_or(false);
            drawn |= d.apply_to_layer_tile(&layer.meta.id, self.lod, self.tx, self.ty, locked, &mut layer_buf);
        }
        if drawn && in_buf {
            if let Some(tint) = e.tint {
                apply_layer_color_tint_tile(&mut layer_buf, tint);
            }
            if let Some(mask) = self.mask_tile(e) {
                apply_mask(&mut layer_buf, mask);
            }
            draw(&layer_buf);
        } else if let Some(src) = src {
            draw(src);
        }
        self.tmp = tmp;
        self.layer_buf = layer_buf;
        Ok(())
    }

    fn mask(&mut self, index: usize, draw: &mut dyn FnMut(Option<&[u8]>)) -> Result<(), String> {
        let e = self.entry(index);
        draw(self.mask_tile(e));
        Ok(())
    }
}

/// Composites the stack for tile `(lod, tx, ty)`. `None` = fully transparent.
#[allow(clippy::too_many_arguments)]
fn build_flat_tile(
    doc: &Document,
    stack: &Stack,
    lod_tiles: &HashMap<LodKey, LodLayerTile>,
    lod: u8,
    tx: i32,
    ty: i32,
    scratch: Option<&dyn ScratchBackend>,
    drafts: Option<&CpuRemoteDraftManager>,
) -> Option<Box<[u32]>> {
    let mut pixels = TilePixels {
        doc,
        stack,
        lod_tiles,
        lod,
        tx,
        ty,
        scratch,
        drafts,
        tmp: Vec::new(),
        mask_tmp: Vec::new(),
        layer_buf: Vec::new(),
    };
    let acc = draw_layers(&stack.steps, &mut pixels, BYTES_32BIT).ok()?;

    if acc.is_empty() {
        return None;
    }
    let mut any = false;
    let out: Box<[u32]> = acc
        .chunks_exact(4)
        .map(|p| {
            let a = u32::from(p[3]);
            if a == 0 {
                return 0u32;
            }
            any = true;
            if a == 255 {
                return 0xFF00_0000 | (u32::from(p[0]) << 16) | (u32::from(p[1]) << 8) | u32::from(p[2]);
            }
            let r = mul_div255(u32::from(p[0]), a);
            let g = mul_div255(u32::from(p[1]), a);
            let b = mul_div255(u32::from(p[2]), a);
            (a << 24) | (r << 16) | (g << 8) | b
        })
        .collect();
    any.then_some(out)
}

// ---------------------------------------------------------------------------------------------
// Resampling
// ---------------------------------------------------------------------------------------------

struct TileGrid<'a> {
    tx0: i32,
    ty0: i32,
    cols: i32,
    rows: i32,
    lod: u8,
    tiles: Vec<Option<&'a [u32]>>,
}

impl<'a> TileGrid<'a> {
    fn new(flat: &'a HashMap<(u8, i32, i32), FlatTile>, vis: &VisibleTiles) -> Self {
        let mut tiles = Vec::with_capacity((vis.cols.max(0) * vis.rows.max(0)) as usize);
        for ty in vis.ty0..vis.ty0 + vis.rows {
            for tx in vis.tx0..vis.tx0 + vis.cols {
                tiles.push(
                    flat.get(&(vis.lod, tx, ty))
                        .and_then(|t| t.data.as_deref()),
                );
            }
        }
        Self {
            tx0: vis.tx0,
            ty0: vis.ty0,
            cols: vis.cols,
            rows: vis.rows,
            lod: vis.lod,
            tiles,
        }
    }

    /// Premultiplied texel at LOD texel coords (0 outside the cached range).
    #[inline(always)]
    fn texel(&self, x: i32, y: i32) -> u32 {
        let gx = (x >> 8) - self.tx0;
        let gy = (y >> 8) - self.ty0;
        if gx < 0 || gy < 0 || gx >= self.cols || gy >= self.rows {
            return 0;
        }
        match self.tiles[(gy * self.cols + gx) as usize] {
            Some(t) => t[(((y & 255) << 8) | (x & 255)) as usize],
            None => 0,
        }
    }
}

#[inline(always)]
fn pack_opaque(rgb: [u8; 3]) -> u32 {
    0xFF00_0000 | (u32::from(rgb[0]) << 16) | (u32::from(rgb[1]) << 8) | u32::from(rgb[2])
}

/// `premul + bg * (1 - a)` for packed `0xAARRGGBB` pixels; result is opaque.
#[inline(always)]
fn over_bg(c: u32, bg: u32) -> u32 {
    let a = c >> 24;
    if a == 255 {
        return c;
    }
    if a == 0 {
        return bg;
    }
    let inv = 255 - a;
    let mut rb = (bg & 0x00FF_00FF) * inv + 0x0080_0080;
    rb = ((rb + ((rb >> 8) & 0x00FF_00FF)) >> 8) & 0x00FF_00FF;
    let mut g = ((bg >> 8) & 0xFF) * inv + 0x80;
    g = ((g + (g >> 8)) >> 8) & 0xFF;
    let bg_scaled = rb | (g << 8);
    0xFF00_0000 | ((c & 0x00FF_FFFF) + bg_scaled)
}

#[inline(always)]
fn bilerp(p00: u32, p10: u32, p01: u32, p11: u32, fx: u32, fy: u32) -> u32 {
    if p00 == p10 && p00 == p01 && p00 == p11 {
        return p00;
    }
    let w00 = ((256 - fx) * (256 - fy)) >> 8;
    let w10 = (fx * (256 - fy)) >> 8;
    let w01 = ((256 - fx) * fy) >> 8;
    let w11 = 256 - w00 - w10 - w01;
    let rb = ((p00 & 0x00FF_00FF) * w00
        + (p10 & 0x00FF_00FF) * w10
        + (p01 & 0x00FF_00FF) * w01
        + (p11 & 0x00FF_00FF) * w11)
        >> 8;
    let ag = (((p00 >> 8) & 0x00FF_00FF) * w00
        + ((p10 >> 8) & 0x00FF_00FF) * w10
        + ((p01 >> 8) & 0x00FF_00FF) * w01
        + ((p11 >> 8) & 0x00FF_00FF) * w11)
        >> 8;
    (rb & 0x00FF_00FF) | ((ag & 0x00FF_00FF) << 8)
}

const CHECKER_LIGHT: u32 = 0xFF28_2828; // 0.157
const CHECKER_DARK: u32 = 0xFF20_2020; // 0.125
const PAPER_WHITE: u32 = 0xFFFF_FFFF;

#[allow(clippy::too_many_arguments)]
fn render_rect(
    canvas: &mut [u32],
    w: u32,
    rect: PxRect,
    m: &ViewMapping,
    grid: &TileGrid<'_>,
    doc_w: u32,
    doc_h: u32,
    params: &CpuViewParams,
) {
    let matte = pack_opaque(params.matte_rgb);
    let inv_scale = 1.0 / (1u32 << grid.lod) as f32;
    let smooth = params.quality == SampleQuality::Smooth;
    let checker = params.show_checkerboard;
    let doc_wf = doc_w as f32;
    let doc_hf = doc_h as f32;
    let (x0, x1) = (rect.x0 as usize, rect.x1 as usize);
    canvas
        .par_chunks_mut(w as usize)
        .enumerate()
        .skip(rect.y0 as usize)
        .take(rect.height() as usize)
        .for_each(|(y, row)| {
            let yf = y as f32;
            let mut dx = m.origin.0 + yf * m.dy.0 + x0 as f32 * m.dx.0;
            let mut dy = m.origin.1 + yf * m.dy.1 + x0 as f32 * m.dx.1;
            for out in &mut row[x0..x1] {
                if dx < 0.0 || dy < 0.0 || dx >= doc_wf || dy >= doc_hf {
                    *out = matte;
                } else {
                    let bg = if checker {
                        if (((dx as i32) >> 4) + ((dy as i32) >> 4)) & 1 == 1 {
                            CHECKER_LIGHT
                        } else {
                            CHECKER_DARK
                        }
                    } else {
                        PAPER_WHITE
                    };
                    let u = dx * inv_scale;
                    let v = dy * inv_scale;
                    let c = if smooth {
                        let uu = u - 0.5;
                        let vv = v - 0.5;
                        let ix = (uu + 1.0) as i32 - 1;
                        let iy = (vv + 1.0) as i32 - 1;
                        let fx = ((uu - ix as f32) * 256.0) as u32;
                        let fy = ((vv - iy as f32) * 256.0) as u32;
                        bilerp(
                            grid.texel(ix, iy),
                            grid.texel(ix + 1, iy),
                            grid.texel(ix, iy + 1),
                            grid.texel(ix + 1, iy + 1),
                            fx.min(256),
                            fy.min(256),
                        )
                    } else {
                        grid.texel(u as i32, v as i32)
                    };
                    *out = over_bg(c, bg);
                }
                dx += m.dx.0;
                dy += m.dx.1;
            }
        });
}

/// Small FNV-1a hasher (stable, allocation-free) for cache keys.
struct Fnv(u64);

impl Fnv {
    fn new() -> Self {
        Self(0xcbf2_9ce4_8422_2325)
    }

    #[inline]
    fn u64(&mut self, v: u64) {
        for b in v.to_le_bytes() {
            self.0 ^= u64::from(b);
            self.0 = self.0.wrapping_mul(0x0000_0100_0000_01B3);
        }
    }

    fn bytes(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.0 ^= u64::from(b);
            self.0 = self.0.wrapping_mul(0x0000_0100_0000_01B3);
        }
    }

    fn finish(&self) -> u64 {
        self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::{DocumentManager, LayerNodeMeta};
    use crate::memory::{InMemoryScratchBackend, MemoryBudgetConfig};
    use crate::tiles::{TileFormat, TileKind};
    use std::sync::Arc;

    fn make_doc(w: u32, h: u32) -> (DocumentManager, String) {
        let mut mgr = DocumentManager::new(
            MemoryBudgetConfig::default(),
            Arc::new(InMemoryScratchBackend::new()),
        );
        mgr.create_document(
            "cpu-test",
            "CPU test",
            crate::document::CanvasDimensions {
                width: w,
                height: h,
                dpi: 72,
            },
            crate::document::CanvasColorMode::Color,
            "#ffffff",
            60.0,
        );
        (mgr, "cpu-test".to_string())
    }

    fn params(w: u32, h: u32, cam: CameraState, quality: SampleQuality) -> CpuViewParams {
        CpuViewParams {
            camera: cam,
            width_px: w,
            height_px: h,
            dpr: 1.0,
            show_checkerboard: false,
            matte_rgb: [10, 20, 30],
            quality,
        }
    }

    fn fill_layer_solid(mgr: &mut DocumentManager, doc_id: &str, rgba: [u8; 4]) -> String {
        let doc = mgr.get_document_mut(doc_id).unwrap();
        let meta = LayerNodeMeta::new_raster("paint".to_string(), "Paint".to_string());
        let added = doc.add_layer(meta, Some(0), true, true);
        let (w, h) = (doc.dimensions.width, doc.dimensions.height);
        let layer = doc.layer_mut(&added.id).unwrap();
        layer.grid.fill_solid_layer(w, h, rgba);
        added.id
    }

    #[test]
    fn camera_centered_doc_shows_matte_outside_and_paint_inside() {
        let (mut mgr, id) = make_doc(512, 512);
        fill_layer_solid(&mut mgr, &id, [255, 0, 0, 255]);
        let doc = mgr.get_document(&id).unwrap();
        let mut r = CpuViewportRenderer::new();
        // 512 doc centered in a 1024×768 viewport at zoom 1.
        let cam = CameraState {
            pan_x: 512.0,
            pan_y: 384.0,
            zoom: 1.0,
            rotation: 0.0,
            flip_x: false,
            flip_y: false,
        };
        let stats = r.render(Some(doc), None, &params(1024, 768, cam, SampleQuality::Smooth));
        assert!(stats.full_redraw);
        assert_eq!(stats.lod, 0);
        let px = |x: usize, y: usize| r.canvas[y * 1024 + x];
        assert_eq!(px(5, 5), 0xFF0A_141E, "matte outside the artboard");
        assert_eq!(px(512, 384), 0xFFFF_0000, "red paint in the middle");
        // Second identical frame: nothing to redraw.
        let again = r.render(Some(doc), None, &params(1024, 768, cam, SampleQuality::Smooth));
        assert!(again.dirty.is_none());
        assert_eq!(again.rebuilt_flat_tiles, 0);
    }

    #[test]
    fn changed_tile_redraws_only_its_screen_rect() {
        let (mut mgr, id) = make_doc(1024, 1024);
        let layer_id = fill_layer_solid(&mut mgr, &id, [0, 0, 255, 255]);
        let cam = CameraState {
            pan_x: 512.0,
            pan_y: 512.0,
            zoom: 1.0,
            rotation: 0.0,
            flip_x: false,
            flip_y: false,
        };
        let mut r = CpuViewportRenderer::new();
        r.render(mgr.get_document(&id), None, &params(1024, 1024, cam, SampleQuality::Smooth));
        {
            let doc = mgr.get_document_mut(&id).unwrap();
            let layer = doc.layer_mut(&layer_id).unwrap();
            layer.grid.set_tile(
                TileCoord::new(1, 1),
                Arc::new(TileData::new_solid(TileFormat::Color32Bit, TileKind::Raster, [0, 255, 0, 255])),
            );
        }
        let stats = r.render(mgr.get_document(&id), None, &params(1024, 1024, cam, SampleQuality::Smooth));
        assert!(!stats.full_redraw);
        assert_eq!(stats.rebuilt_flat_tiles, 1);
        let d = stats.dirty.expect("dirty rect");
        assert!(d.x0 <= 256 && d.x1 >= 512 && d.width() < 300, "{d:?}");
        assert_eq!(r.canvas[300 * 1024 + 300], 0xFF00_FF00);
        assert_eq!(r.canvas[100 * 1024 + 100], 0xFF00_00FF);
    }

    #[test]
    fn zoomed_out_uses_coarse_lod_and_averages_children() {
        let (mut mgr, id) = make_doc(8192, 8192);
        let layer_id = fill_layer_solid(&mut mgr, &id, [255, 255, 255, 255]);
        {
            // Half of a LOD-0 tile is black, the other half transparent.
            let doc = mgr.get_document_mut(&id).unwrap();
            let layer = doc.layer_mut(&layer_id).unwrap();
            let mut raw = vec![0u8; BYTES_32BIT];
            for (i, px) in raw.chunks_exact_mut(4).enumerate() {
                if (i % TS) < 128 {
                    px.copy_from_slice(&[0, 0, 0, 255]);
                }
            }
            layer.grid.set_tile(
                TileCoord::new(0, 0),
                Arc::new(TileData::from_raw(TileFormat::Color32Bit, TileKind::Raster, raw)),
            );
        }
        let cam = CameraState {
            pan_x: 128.0,
            pan_y: 128.0,
            zoom: 1.0 / 32.0,
            rotation: 0.0,
            flip_x: false,
            flip_y: false,
        };
        let mut r = CpuViewportRenderer::new();
        let stats = r.render(mgr.get_document(&id), None, &params(256, 256, cam, SampleQuality::Fast));
        assert_eq!(stats.lod, 5);
        assert_eq!(stats.visible_tiles, 1, "8192 px doc is one LOD 5 tile");
        assert!(stats.rebuilt_layer_lod_tiles >= 1);
        // Doc fills the 256×256 viewport exactly; doc px (0..256) maps to viewport px 0..8.
        let px = r.canvas[0];
        assert_eq!(px, 0xFF00_0000, "black left half of tile (0,0) stays black at LOD 5");
        let px = r.canvas[128 * 256 + 128];
        assert_eq!(px, 0xFFFF_FFFF);
    }

    #[test]
    fn rotation_and_flip_map_pixels_like_the_camera_helpers() {
        let doc_w = 640.0;
        let doc_h = 480.0;
        let cam = CameraState {
            pan_x: 300.0,
            pan_y: 200.0,
            zoom: 1.7,
            rotation: 33.0,
            flip_x: true,
            flip_y: false,
        };
        let m = ViewMapping::new(&cam, doc_w, doc_h, 1.25);
        for &(px, py) in &[(0.0f32, 0.0f32), (120.0, 40.0), (777.0, 555.0)] {
            let (dx, dy) = m.phys_to_doc(px, py);
            let (ex, ey) = crate::camera::viewport_css_to_doc(
                (px + 0.5) / 1.25,
                (py + 0.5) / 1.25,
                doc_w,
                doc_h,
                &cam,
            );
            assert!((dx - ex).abs() < 1e-2 && (dy - ey).abs() < 1e-2, "{dx},{dy} vs {ex},{ey}");
            let (bx, by) = m.doc_to_phys(dx, dy);
            assert!((bx - px).abs() < 1e-2 && (by - py).abs() < 1e-2);
        }
    }

    #[test]
    fn over_bg_and_bilerp_are_exact_on_edges() {
        assert_eq!(over_bg(0, 0xFF12_3456), 0xFF12_3456);
        assert_eq!(over_bg(0xFFAA_BBCC, 0xFF00_0000), 0xFFAA_BBCC);
        // 50% premultiplied black over white ≈ mid gray.
        let g = over_bg(0x8000_0000, 0xFFFF_FFFF);
        assert!((g & 0xFF) >= 126 && (g & 0xFF) <= 128, "{g:08x}");
        assert_eq!(bilerp(0xFF10_2030, 0xFF10_2030, 0xFF10_2030, 0xFF10_2030, 77, 199), 0xFF10_2030);
        assert_eq!(bilerp(0xFF00_0000, 0xFFFF_FFFF, 0xFF00_0000, 0xFFFF_FFFF, 0, 0), 0xFF00_0000);
    }
}
