//! Comic projects: a folder with one `.inkproj` file (settings and page order) and a `pages/`
//! folder of ordinary `.ink` documents.
//!
//! Every operation reads the project file, changes it and writes it back atomically, so the disk
//! stays the only source of truth. Reordering never renames page files. Removed pages move to
//! `removed/`.

use crate::{file_open::normalize_display_path, save_dialog::write_file_atomic};
use ink_engine::{
    document::Point2D,
    io::{copy_ink_as_new_document, read_ink_preview_from_file, write_ink_document_to_file},
    CanvasColorMode, CanvasDimensions, ComicFrame, Document, LayerNode, LayerNodeMeta, LayerType,
    TileFormat,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

pub const PROJECT_EXT: &str = "inkproj";
const PROJECT_FORMAT: &str = "inkstudio-project";
const PROJECT_VERSION: u32 = 1;
const PAGES_DIR: &str = "pages";
const REMOVED_DIR: &str = "removed";
const MAX_PROJECT_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_PAGES: usize = 500;
pub(crate) const MAX_PAGE_DIM: u32 = 32_768;
/// Width in project pages from which a page counts as a spread.
const SPREAD_MIN_PAGES: f64 = 1.5;
pub(crate) const MM_PER_INCH: f64 = 25.4;
const DEFAULT_FRAME_MARGIN_MM: f64 = 15.0;
// Same limits as in src/utils/pageNumbers.ts.
const MAX_START_NUMBER: u32 = 9999;
const MAX_NUMBER_SIZE_MM: f64 = 20.0;
const MAX_NUMBER_MARGIN_MM: f64 = 500.0;
const MAX_FONT_FAMILY_BYTES: usize = 500;

/// Serializes read-modify-write cycles on project files.
static PROJECT_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Side {
    Left,
    Right,
}

/// Print guides, centered on the paper. Drawn as an overlay only.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintGuides {
    pub trim_width_mm: f64,
    pub trim_height_mm: f64,
    pub bleed_mm: f64,
    pub inner_width_mm: f64,
    pub inner_height_mm: f64,
}

/// Settings every new page is created with.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageSpec {
    pub width: u32,
    pub height: u32,
    pub dpi: u32,
    pub color_mode: CanvasColorMode,
    pub background_color: String,
    pub tone_frequency: f32,
    pub frame_folder: bool,
    #[serde(default)]
    pub guides: Option<PrintGuides>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NumberColor {
    Black,
    White,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NumberEdge {
    Top,
    Bottom,
}

/// Horizontal place, seen from the binding of the book.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NumberPlace {
    Outer,
    Center,
    Inner,
}

/// Page numbers shown over the pages and drawn on export. The page files do not contain them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageNumbers {
    pub enabled: bool,
    /// Number of the first page of the project.
    pub start: u32,
    /// First page that shows its number, counted from 1.
    pub first_page: u32,
    pub font_family: String,
    /// Height of the digits.
    pub size_mm: f64,
    pub color: NumberColor,
    /// Outline in the opposite color.
    pub outline: bool,
    pub edge: NumberEdge,
    pub place: NumberPlace,
    /// Distances from the trim edge, or from the paper edge without print guides.
    pub margin_x_mm: f64,
    pub margin_y_mm: f64,
}

impl PageNumbers {
    fn validate(&self) -> Result<(), String> {
        let margin_ok = |mm: f64| (0.0..=MAX_NUMBER_MARGIN_MM).contains(&mm);
        let valid = self.start <= MAX_START_NUMBER
            && (1..=MAX_PAGES as u32).contains(&self.first_page)
            && (1.0..=MAX_NUMBER_SIZE_MM).contains(&self.size_mm)
            && margin_ok(self.margin_x_mm)
            && margin_ok(self.margin_y_mm)
            && self.font_family.len() <= MAX_FONT_FAMILY_BYTES;
        valid.then_some(()).ok_or_else(|| "The page number settings are invalid".to_string())
    }
}

/// Reading layout of the project.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageLayout {
    /// Show pages in pairs, as in a bound book.
    pub facing: bool,
    pub binding: Side,
    /// Side of the spread the first page is on.
    pub start_side: Side,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct PageEntry {
    id: String,
    /// Path relative to the project folder: `pages/<name>.ink`.
    file: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectFile {
    format: String,
    version: u32,
    title: String,
    layout: PageLayout,
    page: PageSpec,
    #[serde(default)]
    page_numbers: Option<PageNumbers>,
    pages: Vec<PageEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPageSnapshot {
    pub id: String,
    pub path: String,
    pub missing: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSnapshot {
    pub path: String,
    pub title: String,
    pub layout: PageLayout,
    pub page: PageSpec,
    pub page_numbers: Option<PageNumbers>,
    pub pages: Vec<ProjectPageSnapshot>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PagePreview {
    pub id: String,
    pub data_url: Option<String>,
}

impl PageSpec {
    fn validate(&self) -> Result<(), String> {
        let dim_ok = |v: u32| (1..=MAX_PAGE_DIM).contains(&v);
        if !dim_ok(self.width) || !dim_ok(self.height) || !(1..=4800).contains(&self.dpi) {
            return Err("Page size or resolution is out of range".to_string());
        }
        if !self.tone_frequency.is_finite() {
            return Err("Tone frequency is invalid".to_string());
        }
        if let Some(g) = &self.guides {
            let values =
                [g.trim_width_mm, g.trim_height_mm, g.bleed_mm, g.inner_width_mm, g.inner_height_mm];
            if values.iter().any(|v| !v.is_finite() || *v < 0.0) {
                return Err("Print guide sizes are invalid".to_string());
            }
        }
        Ok(())
    }

    /// Print guides for a page of this size. A spread in one file is about twice as wide as a page:
    /// its margins at the outer edges stay the same. `guidesForPage` in src/utils/pageNumbers.ts
    /// does the same for the overlay.
    pub(crate) fn guides_for(&self, dims: &CanvasDimensions) -> Option<PrintGuides> {
        let mm = |px: u32, dpi: u32| px as f64 * MM_PER_INCH / dpi.max(1) as f64;
        let (page_width, width) = (mm(self.width, self.dpi), mm(dims.width, dims.dpi));
        let extra = if width > SPREAD_MIN_PAGES * page_width { width - page_width } else { 0.0 };
        self.guides.map(|g| PrintGuides {
            trim_width_mm: g.trim_width_mm + extra,
            inner_width_mm: g.inner_width_mm + extra,
            ..g
        })
    }

    /// Frame rectangle: the inner frame guide when it fits on the paper, else a default margin.
    fn frame_rect(&self) -> (f64, f64, f64, f64) {
        let px = |mm: f64| mm * self.dpi as f64 / MM_PER_INCH;
        let (w, h) = (self.width as f64, self.height as f64);
        if let Some(g) = &self.guides {
            let (iw, ih) = (px(g.inner_width_mm), px(g.inner_height_mm));
            if iw >= 1.0 && ih >= 1.0 && iw <= w && ih <= h {
                return ((w - iw) / 2.0, (h - ih) / 2.0, iw, ih);
            }
        }
        let margin = px(DEFAULT_FRAME_MARGIN_MM).min(w / 4.0).min(h / 4.0);
        (margin, margin, w - 2.0 * margin, h - 2.0 * margin)
    }
}

// ---------------------------------------------------------------------------
// Paths and project file access
// ---------------------------------------------------------------------------

fn random_id() -> Result<String, String> {
    let mut bytes = [0u8; 8];
    getrandom::getrandom(&mut bytes).map_err(|e| format!("Failed to create page id: {e}"))?;
    Ok(hex::encode(bytes))
}

fn project_dir(project_path: &Path) -> Result<&Path, String> {
    project_path
        .parent()
        .ok_or_else(|| "Project file has no parent folder".to_string())
}

/// Returns a subfolder of the project, creating it if needed. A symlink is refused, so page
/// access can never leave the project folder.
fn project_subdir(project_path: &Path, name: &str) -> Result<PathBuf, String> {
    let dir = project_dir(project_path)?.join(name);
    match std::fs::symlink_metadata(&dir) {
        Ok(meta) if meta.is_dir() => Ok(dir),
        Ok(_) => Err(format!("\"{name}\" in the project folder is not a regular folder")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir(&dir)
                .map_err(|e| format!("Failed to create the \"{name}\" folder: {e}"))?;
            Ok(dir)
        }
        Err(e) => Err(format!("Cannot access the \"{name}\" folder: {e}")),
    }
}

/// Folder the page files live in. The caller grants the app read and write access to it.
pub fn pages_dir(project_path: &Path) -> Result<PathBuf, String> {
    project_subdir(project_path, PAGES_DIR)
}

/// Accepts exactly `pages/<name>.ink` and returns `<name>.ink`.
fn page_file_name(file: &str) -> Option<&str> {
    let name = file.strip_prefix(PAGES_DIR)?.strip_prefix('/')?;
    let mut parts = Path::new(name).components();
    let single = matches!(parts.next(), Some(Component::Normal(_))) && parts.next().is_none();
    let plain = !name.contains(['/', '\\', ':', '\0']);
    (single && plain && name.to_ascii_lowercase().ends_with(".ink")).then_some(name)
}

fn load(project_path: &Path) -> Result<ProjectFile, String> {
    let meta = std::fs::metadata(project_path)
        .map_err(|e| format!("Cannot access the project file: {e}"))?;
    if meta.len() > MAX_PROJECT_FILE_BYTES {
        return Err("Project file is too large".to_string());
    }
    let raw = std::fs::read(project_path)
        .map_err(|e| format!("Failed to read the project file: {e}"))?;
    let project: ProjectFile = serde_json::from_slice(&raw)
        .map_err(|e| format!("The project file is damaged or not supported: {e}"))?;
    if project.format != PROJECT_FORMAT {
        return Err("This is not an Ink Studio comic project".to_string());
    }
    if project.version > PROJECT_VERSION {
        return Err("This project was made with a newer version of Ink Studio".to_string());
    }
    project.page.validate()?;
    if let Some(numbers) = &project.page_numbers {
        numbers.validate()?;
    }
    let mut ids = HashSet::new();
    let mut files = HashSet::new();
    for page in &project.pages {
        let name = page_file_name(&page.file)
            .ok_or_else(|| format!("The project lists an invalid page file: \"{}\"", page.file))?;
        if !ids.insert(page.id.as_str()) || !files.insert(name.to_lowercase()) {
            return Err(format!("The project lists a page twice: \"{}\"", page.file));
        }
    }
    Ok(project)
}

fn store(project_path: &Path, project: &ProjectFile) -> Result<(), String> {
    let json = serde_json::to_vec_pretty(project)
        .map_err(|e| format!("Failed to serialize the project: {e}"))?;
    write_file_atomic(project_path, &json)
}

pub(crate) fn is_regular_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
}

fn snapshot(project_path: &Path, project: ProjectFile) -> Result<ProjectSnapshot, String> {
    let dir = project_dir(project_path)?;
    Ok(ProjectSnapshot {
        path: normalize_display_path(project_path),
        title: project.title,
        layout: project.layout,
        page: project.page,
        page_numbers: project.page_numbers,
        pages: project
            .pages
            .into_iter()
            .map(|p| {
                let path = dir.join(&p.file);
                ProjectPageSnapshot {
                    id: p.id,
                    missing: !is_regular_file(&path),
                    path: normalize_display_path(&path),
                }
            })
            .collect(),
    })
}

/// Runs one locked read-modify-write cycle.
fn modify(
    project_path: &Path,
    change: impl FnOnce(&mut ProjectFile) -> Result<(), String>,
) -> Result<ProjectSnapshot, String> {
    let _guard = PROJECT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut project = load(project_path)?;
    change(&mut project)?;
    store(project_path, &project)?;
    snapshot(project_path, project)
}

// ---------------------------------------------------------------------------
// Page files
// ---------------------------------------------------------------------------

/// Hands out unused `page_NNN.ink` names, counting on from the highest number ever used.
struct PageNames {
    next: usize,
}

impl PageNames {
    fn new(pages_dir: &Path, project: Option<&ProjectFile>) -> Self {
        let number = |name: &str| -> Option<usize> {
            name.strip_prefix("page_")?.strip_suffix(".ink")?.parse().ok()
        };
        // Removed pages are named `page_NNN_<id>.ink`
        let removed = |name: &str| -> Option<usize> {
            name.strip_prefix("page_")?.split_once('_')?.0.parse().ok()
        };
        let names_in = |dir: &Path| {
            let entries = std::fs::read_dir(dir).into_iter().flatten().flatten();
            entries.map(|e| e.file_name().to_string_lossy().into_owned()).collect::<Vec<_>>()
        };
        let on_disk = names_in(pages_dir)
            .iter()
            .filter_map(|n| number(n))
            .chain(names_in(&pages_dir.with_file_name(REMOVED_DIR)).iter().filter_map(|n| removed(n)))
            .max();
        let listed = project
            .into_iter()
            .flat_map(|p| &p.pages)
            .filter_map(|p| number(page_file_name(&p.file)?))
            .max();
        Self { next: on_disk.max(listed).unwrap_or(0).saturating_add(1) }
    }

    fn take(&mut self) -> String {
        let name = format!("page_{:03}.ink", self.next);
        self.next += 1;
        name
    }
}

/// Deletes the page files of a failed operation.
struct NewFiles(Vec<PathBuf>);

impl NewFiles {
    fn keep(mut self) {
        self.0.clear();
    }
}

impl Drop for NewFiles {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Builds a blank page outside the document manager, so the open document is not touched.
fn blank_page(id: &str, spec: &PageSpec) -> Document {
    let mut doc = Document::new_blank(
        id,
        id,
        CanvasDimensions { width: spec.width, height: spec.height, dpi: spec.dpi },
        spec.color_mode,
        &spec.background_color,
        spec.tone_frequency,
        1,
    );
    if spec.frame_folder {
        let folder_id = format!("frame-folder-{id}");
        let px = |mm: f64| (mm * spec.dpi as f64 / MM_PER_INCH) as f32;
        let (x, y, w, h) = spec.frame_rect();
        let mut meta = LayerNodeMeta::new_raster(&folder_id, "Frame 1");
        meta.layer_type = LayerType::FrameFolder;
        // Same border and gutters as `createRectFrame` in src/utils/frameEngine.ts.
        meta.comic_frames = Some(vec![ComicFrame {
            id: format!("frame-{id}"),
            layer_id: folder_id.clone(),
            polygon: [(x, y), (x + w, y), (x + w, y + h), (x, y + h)]
                .map(|(x, y)| Point2D { x, y })
                .to_vec(),
            border_width: px(0.5).round().max(2.0),
            gutter_vertical: px(3.0),
            gutter_horizontal: px(5.0),
            clip_children: true,
            fill_background: Some(true),
            fill_color: Some("#ffffff".to_string()),
            stroke_color: Some("#000000".to_string()),
        }]);
        // The drawing layer goes into the frame.
        if let Some(layer) = doc.layers.first_mut() {
            meta.expression_color = layer.meta.expression_color;
            layer.meta.parent_id = Some(folder_id);
        }
        doc.layers.insert(0, LayerNode::new(meta, TileFormat::Color32Bit));
    }
    doc
}

fn write_blank_pages(
    pages_dir: &Path,
    spec: &PageSpec,
    names: &mut PageNames,
    count: usize,
    new_files: &mut NewFiles,
) -> Result<Vec<PageEntry>, String> {
    (0..count)
        .map(|_| {
            let id = random_id()?;
            let name = names.take();
            let path = pages_dir.join(&name);
            new_files.0.push(path.clone());
            write_ink_document_to_file(&blank_page(&id, spec), &path, 1, None)?;
            Ok(PageEntry { id, file: format!("{PAGES_DIR}/{name}") })
        })
        .collect()
}

fn check_page_total(total: usize) -> Result<(), String> {
    if (1..=MAX_PAGES).contains(&total) {
        Ok(())
    } else {
        Err(format!("A project can have 1 to {MAX_PAGES} pages"))
    }
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/// Creates `<parent>/<name>/<name>.inkproj` with blank pages, where `target` is the chosen
/// `<parent>/<name>.inkproj`. Returns the path of the new project file too.
pub fn create(
    target: &Path,
    layout: PageLayout,
    page: PageSpec,
    page_count: usize,
) -> Result<(PathBuf, ProjectSnapshot), String> {
    let spec = page.clone();
    create_with(target, layout, page, page_count, |pages_dir, names, new_files| {
        write_blank_pages(pages_dir, &spec, names, page_count, new_files)
    })
}

/// Creates a project with one page per document. `load` gets the page index and returns the
/// document; only one is in memory at a time.
pub(crate) fn create_from_documents(
    target: &Path,
    layout: PageLayout,
    page: PageSpec,
    page_count: usize,
    mut load: impl FnMut(usize, &str) -> Result<Document, String>,
) -> Result<(PathBuf, ProjectSnapshot), String> {
    create_with(target, layout, page, page_count, |pages_dir, names, new_files| {
        (0..page_count)
            .map(|index| {
                let id = random_id()?;
                let name = names.take();
                let path = pages_dir.join(&name);
                let doc = load(index, &id)?;
                new_files.0.push(path.clone());
                write_ink_document_to_file(&doc, &path, 1, None)?;
                Ok(PageEntry { id, file: format!("{PAGES_DIR}/{name}") })
            })
            .collect()
    })
}

/// Makes the project folder, lets `write_pages` fill it and removes it again on failure.
fn create_with(
    target: &Path,
    layout: PageLayout,
    page: PageSpec,
    page_count: usize,
    write_pages: impl FnOnce(&Path, &mut PageNames, &mut NewFiles) -> Result<Vec<PageEntry>, String>,
) -> Result<(PathBuf, ProjectSnapshot), String> {
    page.validate()?;
    check_page_total(page_count)?;
    let title = target
        .file_stem()
        .map(|s| s.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Project name is missing".to_string())?;
    let dir = target
        .parent()
        .ok_or_else(|| "Project location is missing".to_string())?
        .join(&title);
    std::fs::create_dir(&dir).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            format!("A folder named \"{title}\" already exists there")
        } else {
            format!("Failed to create the project folder: {e}")
        }
    })?;

    let project_path = dir.join(format!("{title}.{PROJECT_EXT}"));
    let result = (|| {
        let pages_dir = pages_dir(&project_path)?;
        let mut new_files = NewFiles(Vec::new());
        let mut names = PageNames { next: 1 };
        let pages = write_pages(&pages_dir, &mut names, &mut new_files)?;
        let project = ProjectFile {
            format: PROJECT_FORMAT.to_string(),
            version: PROJECT_VERSION,
            title,
            layout,
            page,
            page_numbers: None,
            pages,
        };
        store(&project_path, &project)?;
        new_files.keep();
        snapshot(&project_path, project)
    })();
    match result {
        Ok(snap) => Ok((project_path, snap)),
        Err(e) => {
            // Only removes the folders made above; both are empty after the page cleanup.
            let _ = std::fs::remove_dir(dir.join(PAGES_DIR));
            let _ = std::fs::remove_dir(&dir);
            Err(e)
        }
    }
}

pub fn open(project_path: &Path) -> Result<ProjectSnapshot, String> {
    snapshot(project_path, load(project_path)?)
}

pub fn set_layout(project_path: &Path, layout: PageLayout) -> Result<ProjectSnapshot, String> {
    modify(project_path, |project| {
        project.layout = layout;
        Ok(())
    })
}

pub fn set_page_numbers(project_path: &Path, numbers: PageNumbers) -> Result<ProjectSnapshot, String> {
    numbers.validate()?;
    modify(project_path, |project| {
        project.page_numbers = Some(numbers);
        Ok(())
    })
}

pub fn add_pages(project_path: &Path, index: usize, count: usize) -> Result<ProjectSnapshot, String> {
    let pages_dir = pages_dir(project_path)?;
    let mut new_files = NewFiles(Vec::new());
    let snap = modify(project_path, |project| {
        check_page_total(project.pages.len().saturating_add(count))?;
        let mut names = PageNames::new(&pages_dir, Some(project));
        let added =
            write_blank_pages(&pages_dir, &project.page, &mut names, count, &mut new_files)?;
        let at = index.min(project.pages.len());
        project.pages.splice(at..at, added);
        Ok(())
    })?;
    new_files.keep();
    Ok(snap)
}

/// Copies each page file and puts the copy right after its original.
pub fn duplicate_pages(project_path: &Path, ids: &[String]) -> Result<ProjectSnapshot, String> {
    let pages_dir = pages_dir(project_path)?;
    let mut new_files = NewFiles(Vec::new());
    let snap = modify(project_path, |project| {
        let mut names = PageNames::new(&pages_dir, Some(project));
        let mut pages = Vec::with_capacity(project.pages.len() + ids.len());
        for page in std::mem::take(&mut project.pages) {
            let copy = if ids.contains(&page.id) {
                let source = project_dir(project_path)?.join(&page.file);
                if !is_regular_file(&source) {
                    return Err(format!("Page file is missing: \"{}\"", page.file));
                }
                let name = names.take();
                let target = pages_dir.join(&name);
                new_files.0.push(target.clone());
                let id = random_id()?;
                copy_ink_as_new_document(&source, &target, &format!("tl-{id}"))
                    .map_err(|e| format!("Failed to copy \"{}\": {e}", page.file))?;
                Some(PageEntry { id, file: format!("{PAGES_DIR}/{name}") })
            } else {
                None
            };
            pages.push(page);
            pages.extend(copy);
        }
        check_page_total(pages.len())?;
        project.pages = pages;
        Ok(())
    })?;
    new_files.keep();
    Ok(snap)
}

/// Takes pages out of the project and moves their files to `removed/`.
pub fn remove_pages(project_path: &Path, ids: &[String]) -> Result<ProjectSnapshot, String> {
    let removed_dir = project_subdir(project_path, REMOVED_DIR)?;
    let mut removed = Vec::new();
    let snap = modify(project_path, |project| {
        let (gone, kept): (Vec<_>, Vec<_>) =
            std::mem::take(&mut project.pages).into_iter().partition(|p| ids.contains(&p.id));
        if kept.is_empty() {
            return Err("A project needs at least one page".to_string());
        }
        project.pages = kept;
        removed = gone;
        Ok(())
    })?;
    // The project file is already updated: a file that cannot be moved stays in `pages/`, unlisted.
    let dir = project_dir(project_path)?;
    for page in &removed {
        let source = dir.join(&page.file);
        if !is_regular_file(&source) {
            continue;
        }
        let stem = source.file_stem().unwrap_or_default().to_string_lossy().into_owned();
        let target = removed_dir.join(format!("{stem}_{}.ink", page.id));
        if let Err(e) = std::fs::rename(&source, &target) {
            eprintln!("[Project] Failed to move {} to removed: {e}", source.display());
        }
    }
    Ok(snap)
}

pub fn reorder_pages(project_path: &Path, ids: &[String]) -> Result<ProjectSnapshot, String> {
    modify(project_path, |project| {
        let mut rest = std::mem::take(&mut project.pages);
        let mut ordered = Vec::with_capacity(rest.len());
        for id in ids {
            let at = rest
                .iter()
                .position(|p| &p.id == id)
                .ok_or_else(|| "The page order does not match the project".to_string())?;
            ordered.push(rest.remove(at));
        }
        if !rest.is_empty() {
            return Err("The page order does not match the project".to_string());
        }
        project.pages = ordered;
        Ok(())
    })
}

pub(crate) struct ExportPage {
    pub id: String,
    /// Position in the project, from 1.
    pub number: usize,
    pub path: PathBuf,
}

/// Pages chosen for an export, in reading order.
pub(crate) struct ExportPages {
    pub binding: Side,
    /// Settings of new pages, with the print sizes.
    pub page: PageSpec,
    /// Number of pages in the whole project.
    pub total: usize,
    pub pages: Vec<ExportPage>,
}

pub(crate) fn export_pages(project_path: &Path, ids: &[String]) -> Result<ExportPages, String> {
    let project = load(project_path)?;
    let dir = pages_dir(project_path)?;
    let wanted: HashSet<&str> = ids.iter().map(String::as_str).collect();
    let pages: Vec<_> = project
        .pages
        .iter()
        .enumerate()
        .filter(|(_, p)| wanted.contains(p.id.as_str()))
        .filter_map(|(i, p)| {
            let path = dir.join(page_file_name(&p.file)?);
            Some(ExportPage { id: p.id.clone(), number: i + 1, path })
        })
        .collect();
    if pages.is_empty() || pages.len() != wanted.len() {
        return Err("The chosen pages do not match the project".to_string());
    }
    Ok(ExportPages {
        binding: project.layout.binding,
        page: project.page,
        total: project.pages.len(),
        pages,
    })
}

pub fn page_previews(project_path: &Path, ids: &[String]) -> Result<Vec<PagePreview>, String> {
    let project = load(project_path)?;
    let dir = project_dir(project_path)?;
    Ok(project
        .pages
        .into_iter()
        .filter(|p| ids.contains(&p.id))
        .map(|p| {
            let path = dir.join(&p.file);
            let png = is_regular_file(&path).then(|| read_ink_preview_from_file(&path)).flatten();
            PagePreview {
                id: p.id,
                data_url: png.map(|b| ink_engine::io::png_bytes_to_data_url(&b)),
            }
        })
        .collect())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use ink_engine::io::parse_ink_document;

    pub(crate) struct TempDir(pub PathBuf);

    impl TempDir {
        pub(crate) fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("inkstudio_project_{}", random_id().unwrap()));
            std::fs::create_dir(&dir).unwrap();
            Self(std::fs::canonicalize(dir).unwrap())
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    const LAYOUT: PageLayout =
        PageLayout { facing: true, binding: Side::Right, start_side: Side::Left };

    pub(crate) fn spec() -> PageSpec {
        PageSpec {
            width: 400,
            height: 600,
            dpi: 72,
            color_mode: CanvasColorMode::Monochrome,
            background_color: "#ffffff".to_string(),
            tone_frequency: 60.0,
            frame_folder: true,
            guides: Some(PrintGuides {
                trim_width_mm: 120.0,
                trim_height_mm: 180.0,
                bleed_mm: 3.0,
                inner_width_mm: 100.0,
                inner_height_mm: 150.0,
            }),
        }
    }

    pub(crate) fn make(tmp: &TempDir, count: usize) -> (PathBuf, ProjectSnapshot) {
        create(&tmp.0.join("Manga.inkproj"), LAYOUT, spec(), count).unwrap()
    }

    pub(crate) fn ids(snap: &ProjectSnapshot) -> Vec<String> {
        snap.pages.iter().map(|p| p.id.clone()).collect()
    }

    #[test]
    fn creates_pages_that_open_as_documents() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 3);
        assert_eq!(path, tmp.0.join("Manga").join("Manga.inkproj"));
        assert_eq!(snap.title, "Manga");
        assert_eq!(snap.pages.len(), 3);
        assert!(snap.pages.iter().all(|p| !p.missing));

        let bytes = std::fs::read(&snap.pages[1].path).unwrap();
        let doc = parse_ink_document(&bytes, "doc", "page", 10).unwrap();
        assert_eq!((doc.dimensions.width, doc.dimensions.height), (400, 600));
        assert_eq!(doc.color_mode, CanvasColorMode::Monochrome);
        assert_eq!(doc.layers.len(), 3);
        let folder = &doc.layers[0].meta;
        assert_eq!(folder.layer_type, LayerType::FrameFolder);
        assert_eq!(doc.layers[1].meta.parent_id.as_ref(), Some(&folder.id));
        // The frame follows the inner frame guide: 100 mm at 72 dpi.
        let polygon = &folder.comic_frames.as_ref().unwrap()[0].polygon;
        assert!((polygon[1].x - polygon[0].x - 100.0 * 72.0 / 25.4).abs() < 1e-6);
    }

    #[test]
    fn accepts_the_settings_sent_by_the_dialog() {
        let page: PageSpec = serde_json::from_str(
            r##"{"width":6071,"height":8598,"dpi":600,"colorMode":"monochrome",
                "backgroundColor":"#ffffff","toneFrequency":60,"frameFolder":true,
                "guides":{"trimWidthMm":220,"trimHeightMm":310,"bleedMm":5,
                "innerWidthMm":180,"innerHeightMm":270}}"##,
        )
        .unwrap();
        assert_eq!(page.color_mode, CanvasColorMode::Monochrome);
        assert_eq!(page.guides.unwrap().bleed_mm, 5.0);
        let layout: PageLayout =
            serde_json::from_str(r#"{"facing":true,"binding":"right","startSide":"left"}"#).unwrap();
        assert_eq!(layout, LAYOUT);
    }

    /// Full-size manga pages. Run with `--ignored --nocapture` to see the timing.
    #[test]
    #[ignore]
    fn times_full_size_pages() {
        let tmp = TempDir::new();
        let page = PageSpec { width: 6071, height: 8598, dpi: 600, ..spec() };
        let start = std::time::Instant::now();
        let (path, snap) = create(&tmp.0.join("Big.inkproj"), LAYOUT, page, 24).unwrap();
        println!("24 pages: {:?}", start.elapsed());
        println!("page size: {} bytes", std::fs::metadata(&snap.pages[0].path).unwrap().len());
        let start = std::time::Instant::now();
        page_previews(&path, &ids(&snap)).unwrap();
        println!("24 previews: {:?}", start.elapsed());
    }

    #[test]
    fn refuses_to_reuse_an_existing_folder() {
        let tmp = TempDir::new();
        make(&tmp, 1);
        let before = std::fs::read(tmp.0.join("Manga/Manga.inkproj")).unwrap();
        assert!(create(&tmp.0.join("Manga.inkproj"), LAYOUT, spec(), 1).is_err());
        assert_eq!(before, std::fs::read(tmp.0.join("Manga/Manga.inkproj")).unwrap());
    }

    #[test]
    fn rejects_bad_counts_and_sizes_without_leaving_a_folder() {
        let tmp = TempDir::new();
        let target = tmp.0.join("Manga.inkproj");
        assert!(create(&target, LAYOUT, spec(), 0).is_err());
        assert!(create(&target, LAYOUT, spec(), MAX_PAGES + 1).is_err());
        assert!(create(&target, LAYOUT, PageSpec { width: 0, ..spec() }, 1).is_err());
        assert!(!tmp.0.join("Manga").exists());
    }

    #[test]
    fn adds_duplicates_reorders_and_removes() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 2);
        let first = ids(&snap);

        let added = add_pages(&path, 1, 2).unwrap();
        assert_eq!(added.pages.len(), 4);
        assert_eq!((&added.pages[0].id, &added.pages[3].id), (&first[0], &first[1]));

        let duplicated = duplicate_pages(&path, &[first[0].clone()]).unwrap();
        assert_eq!(duplicated.pages.len(), 5);
        assert_eq!(
            std::fs::read(&duplicated.pages[0].path).unwrap(),
            std::fs::read(&duplicated.pages[1].path).unwrap()
        );

        let mut order = ids(&duplicated);
        order.reverse();
        assert_eq!(ids(&reorder_pages(&path, &order).unwrap()), order);
        assert!(reorder_pages(&path, &order[1..]).is_err());
        assert_eq!(ids(&open(&path).unwrap()), order);

        let gone = duplicated.pages[1].clone();
        let left = remove_pages(&path, &[gone.id.clone()]).unwrap();
        assert_eq!(left.pages.len(), 4);
        assert!(!Path::new(&gone.path).exists());
        assert_eq!(std::fs::read_dir(tmp.0.join("Manga/removed")).unwrap().count(), 1);
        assert!(remove_pages(&path, &ids(&left)).is_err());
        assert_eq!(open(&path).unwrap().pages.len(), 4);
    }

    #[test]
    fn a_duplicated_page_gets_its_own_recording() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 1);
        let original = Path::new(&snap.pages[0].path);
        let mut doc = blank_page("recorded", &spec());
        doc.timelapse = Some(serde_json::json!({
            "recordingId": "rec-1", "enabled": true, "frameCount": 7, "nextIndex": 9, "fps": 24
        }));
        write_ink_document_to_file(&doc, original, 1, None).unwrap();
        let before = std::fs::read(original).unwrap();

        let page = duplicate_pages(&path, &ids(&snap)).unwrap().pages[1].clone();
        let copy = page.path;
        assert_eq!(std::fs::read(original).unwrap(), before);
        let read = |bytes: &[u8]| ink_engine::io::parse_ink_document(bytes, "d", "d", 1).unwrap();
        let (first, second) = (read(&before), read(&std::fs::read(&copy).unwrap()));
        assert_eq!(
            second.timelapse,
            Some(serde_json::json!({
                "recordingId": format!("tl-{}", page.id), "enabled": true, "frameCount": 0, "fps": 24
            }))
        );
        assert_eq!(second.layers.len(), first.layers.len());
        assert_eq!(
            read_ink_preview_from_file(Path::new(&copy)),
            read_ink_preview_from_file(original)
        );
    }

    #[test]
    fn an_unreadable_page_is_duplicated_unchanged() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 1);
        let mut bytes = std::fs::read(&snap.pages[0].path).unwrap();
        bytes.truncate(bytes.len() / 2);
        std::fs::write(&snap.pages[0].path, &bytes).unwrap();
        let copy = duplicate_pages(&path, &ids(&snap)).unwrap().pages[1].path.clone();
        assert_eq!(std::fs::read(copy).unwrap(), bytes);
    }

    #[test]
    fn a_new_page_does_not_take_the_name_of_a_removed_one() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 2);
        let last = snap.pages[1].clone();
        remove_pages(&path, &[last.id]).unwrap();
        let added = add_pages(&path, 1, 1).unwrap();
        assert_ne!(added.pages[1].path, last.path);
    }

    #[test]
    fn keeps_page_numbers_and_opens_projects_without_them() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 2);
        assert_eq!(snap.page_numbers, None);
        // A project file from before this setting
        let json = std::fs::read_to_string(&path).unwrap();
        let old: String = json.lines().filter(|l| !l.contains("pageNumbers")).collect();
        assert_ne!(json.lines().collect::<String>(), old);
        std::fs::write(&path, old).unwrap();
        assert_eq!(open(&path).unwrap().page_numbers, None);

        // As sent by the dialog
        let numbers: PageNumbers = serde_json::from_str(
            r#"{"enabled":true,"start":0,"firstPage":2,"fontFamily":"Arial, sans-serif",
                "sizeMm":3,"color":"white","outline":true,"edge":"bottom","place":"outer",
                "marginXMm":8,"marginYMm":7.5}"#,
        )
        .unwrap();
        set_page_numbers(&path, numbers.clone()).unwrap();
        let mut order = ids(&snap);
        order.reverse();
        reorder_pages(&path, &order).unwrap();
        assert_eq!(open(&path).unwrap().page_numbers, Some(numbers.clone()));

        for bad in [
            PageNumbers { start: 10_000, ..numbers.clone() },
            PageNumbers { first_page: 0, ..numbers.clone() },
            PageNumbers { size_mm: 0.0, ..numbers.clone() },
            PageNumbers { size_mm: f64::NAN, ..numbers.clone() },
            PageNumbers { margin_x_mm: -1.0, ..numbers.clone() },
            PageNumbers { font_family: "a".repeat(501), ..numbers.clone() },
        ] {
            assert!(set_page_numbers(&path, bad).is_err());
        }
        assert_eq!(open(&path).unwrap().page_numbers, Some(numbers));
    }

    #[test]
    fn page_names_are_never_reused() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 3);
        std::fs::remove_file(&snap.pages[2].path).unwrap();
        let added = add_pages(&path, 3, 1).unwrap();
        assert!(added.pages[2].missing);
        assert!(added.pages[3].path.ends_with("page_004.ink"));
    }

    #[test]
    fn rejects_page_paths_outside_the_pages_folder() {
        for bad in [
            "../secret.ink",
            "pages/../../secret.ink",
            "pages/sub/a.ink",
            "/etc/a.ink",
            "pages/..",
            "pages/a.png",
            "pages/a\\b.ink",
            "pages/C:a.ink",
            "pages/",
        ] {
            assert_eq!(page_file_name(bad), None, "{bad}");
        }
        assert_eq!(page_file_name("pages/page_001.ink"), Some("page_001.ink"));

        let tmp = TempDir::new();
        let (path, _) = make(&tmp, 1);
        let json = std::fs::read_to_string(&path).unwrap();
        std::fs::write(&path, json.replace("pages/page_001.ink", "pages/../../x.ink")).unwrap();
        assert!(open(&path).is_err());
    }

    #[test]
    fn survives_moving_the_project_folder() {
        let tmp = TempDir::new();
        make(&tmp, 2);
        std::fs::rename(tmp.0.join("Manga"), tmp.0.join("Moved")).unwrap();
        let snap = open(&tmp.0.join("Moved/Manga.inkproj")).unwrap();
        assert!(snap.pages.iter().all(|p| !p.missing));
    }

    #[test]
    fn reads_previews_and_reports_missing_ones() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 2);
        std::fs::remove_file(&snap.pages[1].path).unwrap();
        let previews = page_previews(&path, &ids(&snap)).unwrap();
        assert!(previews[0].data_url.as_ref().unwrap().starts_with("data:image/png;base64,"));
        assert_eq!(previews[1].data_url, None);

        // The quick read of the leading entry gives the same picture as the full parser.
        let page = Path::new(&snap.pages[0].path);
        let full = ink_engine::io::extract_ink_preview(&std::fs::read(page).unwrap());
        assert!(full.is_some());
        assert_eq!(read_ink_preview_from_file(page), full);
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_symlinked_pages_folder() {
        let tmp = TempDir::new();
        let (path, _) = make(&tmp, 1);
        let pages = tmp.0.join("Manga/pages");
        std::fs::rename(&pages, tmp.0.join("elsewhere")).unwrap();
        std::os::unix::fs::symlink(tmp.0.join("elsewhere"), &pages).unwrap();
        assert!(pages_dir(&path).is_err());
    }
}
