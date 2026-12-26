//! Rulers that belong to a layer, like the special rulers and guides of Clip Studio Paint.
//!
//! `src/utils/layerRulers.ts` shows and edits them. Which rulers apply is decided the same way
//! there and in `Document::rulers_for_layer`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LayerRulerKind {
    /// Lines through the center.
    Radial,
    /// Lines at the angle, through any point.
    Parallel,
    /// Ellipses around the center with the proportions of the radii.
    Concentric,
    /// One line at the angle. Only strokes that start next to it snap.
    Guide,
}

/// Layers a ruler works for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LayerRulerScope {
    /// Its own layer, for a folder everything in it.
    #[default]
    Layer,
    /// All layers in the folder of its layer.
    Folder,
    /// All layers. In a page of a spread, those of the page.
    All,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerRuler {
    pub id: String,
    pub kind: LayerRulerKind,
    #[serde(default)]
    pub scope: LayerRulerScope,
    #[serde(default = "default_true")]
    pub visible: bool,
    #[serde(default = "default_true")]
    pub snap_enabled: bool,
    /// Has no handles on the canvas.
    #[serde(default)]
    pub locked: bool,
    /// Center in document pixels.
    pub x: f64,
    pub y: f64,
    /// Clockwise angle in degrees.
    #[serde(default)]
    pub angle: f64,
    #[serde(default = "default_radius")]
    pub radius_x: f64,
    #[serde(default = "default_radius")]
    pub radius_y: f64,
}

fn default_true() -> bool {
    true
}

fn default_radius() -> f64 {
    100.0
}

/// Farther away than any canvas. Snapping to larger numbers would lose the place of the pen.
const MAX_COORDINATE: f64 = 1e7;

impl LayerRuler {
    pub fn is_in_range(&self) -> bool {
        [self.x, self.y, self.angle, self.radius_x, self.radius_y]
            .iter()
            .all(|v| v.abs() <= MAX_COORDINATE)
    }

    fn direction(&self) -> (f64, f64) {
        let (sin, cos) = self.angle.to_radians().sin_cos();
        (cos, sin)
    }
}

/// A radial line that takes the direction of the stroke would always fit best. Rulers with a
/// direction of their own come first up to 15 degrees.
const OPEN_FIT: f64 = 0.966;

/// How close to a guide a stroke has to start, in screen pixels.
const GUIDE_RANGE: f64 = 10.0;

/// The line or ellipse of a ruler that a stroke follows.
#[derive(Debug, Clone, Copy)]
pub enum LayerRulerPath {
    /// The direction is open while the stroke starts at the center of a radial ruler.
    Line { x: f64, y: f64, dir: Option<(f64, f64)> },
    Ellipse { x: f64, y: f64, axis: (f64, f64), radii: (f64, f64), size: f64 },
}

impl LayerRulerPath {
    fn is_open(&self) -> bool {
        matches!(self, Self::Line { dir: None, .. })
    }

    pub fn snap(&self, x: f64, y: f64) -> (f64, f64) {
        match *self {
            Self::Line { x: cx, y: cy, dir } => {
                let (dx, dy) = dir.unwrap_or((0.0, 0.0));
                let t = (x - cx) * dx + (y - cy) * dy;
                (cx + dx * t, cy + dy * t)
            }
            Self::Ellipse { x: cx, y: cy, axis: (ax, ay), radii: (rx, ry), size } => {
                let (dx, dy) = (x - cx, y - cy);
                let (u, v) = ((dx * ax + dy * ay) / rx, (dy * ax - dx * ay) / ry);
                let len = u.hypot(v);
                let (u, v) = if len > 1e-9 { (u / len, v / len) } else { (1.0, 0.0) };
                let (u, v) = (u * size * rx, v * size * ry);
                (cx + u * ax - v * ay, cy + u * ay + v * ax)
            }
        }
    }

    /// Direction of the path at a point on it.
    fn direction_at(&self, x: f64, y: f64) -> Option<(f64, f64)> {
        match *self {
            Self::Line { dir, .. } => dir,
            Self::Ellipse { x: cx, y: cy, axis: (ax, ay), radii: (rx, ry), .. } => {
                let (dx, dy) = (x - cx, y - cy);
                let (u, v) = ((dx * ax + dy * ay) / rx, (dy * ax - dx * ay) / ry);
                let (tu, tv) = (-v * rx, u * ry);
                let (tx, ty) = (tu * ax - tv * ay, tu * ay + tv * ax);
                let len = tx.hypot(ty);
                (len > 1e-9).then(|| (tx / len, ty / len))
            }
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct Candidate {
    path: LayerRulerPath,
    is_guide: bool,
}

/// What a stroke that starts at a point does.
#[derive(Debug, Clone)]
pub enum LayerRulerStart {
    Path(LayerRulerPath),
    /// The direction of the stroke decides.
    Open(LayerRulerChoice),
}

#[derive(Debug, Clone)]
pub struct LayerRulerChoice {
    candidates: Vec<Candidate>,
    start: (f64, f64),
    lock_distance: f64,
}

impl LayerRulerStart {
    /// `None` when no ruler applies to a stroke that starts here.
    pub fn new(rulers: &[LayerRuler], x: f64, y: f64, zoom: f64) -> Option<Self> {
        let zoom = zoom.clamp(0.05, 64.0);
        let lock_distance = (6.0 / zoom).clamp(1.0, 24.0);
        let is_usable = |r: &&LayerRuler| r.visible && r.snap_enabled && r.is_in_range();
        let candidates: Vec<_> = rulers
            .iter()
            .filter(is_usable)
            .filter_map(|ruler| {
                let direction = ruler.direction();
                let (dx, dy) = (x - ruler.x, y - ruler.y);
                let path = match ruler.kind {
                    LayerRulerKind::Guide => {
                        LayerRulerPath::Line { x: ruler.x, y: ruler.y, dir: Some(direction) }
                    }
                    LayerRulerKind::Parallel => LayerRulerPath::Line { x, y, dir: Some(direction) },
                    LayerRulerKind::Radial => {
                        let len = dx.hypot(dy);
                        let dir = (len > lock_distance).then(|| (dx / len, dy / len));
                        LayerRulerPath::Line { x: ruler.x, y: ruler.y, dir }
                    }
                    // The center has no ellipse to follow
                    LayerRulerKind::Concentric if dx.hypot(dy) <= lock_distance => return None,
                    LayerRulerKind::Concentric => {
                        let radii = (ruler.radius_x.abs().max(1e-3), ruler.radius_y.abs().max(1e-3));
                        let size = ((dx * direction.0 + dy * direction.1) / radii.0)
                            .hypot((dy * direction.0 - dx * direction.1) / radii.1);
                        LayerRulerPath::Ellipse { x: ruler.x, y: ruler.y, axis: direction, radii, size }
                    }
                };
                let is_guide = ruler.kind == LayerRulerKind::Guide;
                let (px, py) = path.snap(x, y);
                let is_near = !is_guide || (px - x).hypot(py - y) <= GUIDE_RANGE / zoom;
                is_near.then_some(Candidate { path, is_guide })
            })
            .collect();
        match candidates.as_slice() {
            [] => None,
            [Candidate { path, is_guide: false }] if !path.is_open() => Some(Self::Path(*path)),
            _ => Some(Self::Open(LayerRulerChoice { candidates, start: (x, y), lock_distance })),
        }
    }
}

impl LayerRulerChoice {
    /// The path for a stroke that has come to this point, `Some(None)` if it follows no ruler,
    /// or `None` while it is too short to tell.
    pub fn decide(&self, x: f64, y: f64) -> Option<Option<LayerRulerPath>> {
        let (dx, dy) = (x - self.start.0, y - self.start.1);
        let dist = dx.hypot(dy);
        if dist < self.lock_distance {
            return None;
        }
        let (ux, uy) = (dx / dist, dy / dist);
        let mut best = None;
        let mut best_fit = -1.0;
        let mut is_too_close = false;
        for candidate in &self.candidates {
            let mut path = candidate.path;
            let is_open = path.is_open();
            // From the center of a radial ruler every direction is one of its lines
            if let LayerRulerPath::Line { x: cx, y: cy, dir: dir @ None } = &mut path {
                let (dx, dy) = (x - *cx, y - *cy);
                let len = dx.hypot(dy);
                // Right next to the center the angle is mostly noise
                if len < self.lock_distance {
                    is_too_close = true;
                    continue;
                }
                *dir = Some((dx / len, dy / len));
            }
            let fit = if is_open {
                OPEN_FIT
            } else {
                path.direction_at(self.start.0, self.start.1)
                    .map_or(0.0, |(tx, ty)| (ux * tx + uy * ty).abs())
            };
            // A guide does not hold a stroke that crosses it
            let is_crossed = candidate.is_guide && fit < std::f64::consts::FRAC_1_SQRT_2;
            if fit > best_fit && !is_crossed {
                best_fit = fit;
                best = Some(path);
            }
        }
        (!is_too_close || best_fit >= OPEN_FIT).then_some(best)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ruler(kind: LayerRulerKind, x: f64, y: f64, angle: f64) -> LayerRuler {
        LayerRuler {
            id: "r".into(),
            kind,
            scope: LayerRulerScope::Layer,
            visible: true,
            snap_enabled: true,
            locked: false,
            x,
            y,
            angle,
            radius_x: 200.0,
            radius_y: 100.0,
        }
    }

    fn assert_near((x, y): (f64, f64), (ex, ey): (f64, f64)) {
        assert!((x - ex).abs() < 1e-6 && (y - ey).abs() < 1e-6, "({x}, {y}) is not ({ex}, {ey})");
    }

    /// The snapped start and points of a stroke, `None` if no ruler applies at the start.
    fn follow(
        rulers: &[LayerRuler],
        zoom: f64,
        points: &[(f64, f64)],
    ) -> Option<Vec<(f64, f64)>> {
        let start = LayerRulerStart::new(rulers, points[0].0, points[0].1, zoom)?;
        let path = match &start {
            LayerRulerStart::Path(path) => Some(*path),
            LayerRulerStart::Open(choice) => {
                points.iter().find_map(|&(x, y)| choice.decide(x, y)).unwrap()
            }
        };
        Some(points.iter().map(|&(x, y)| path.map_or((x, y), |p| p.snap(x, y))).collect())
    }

    fn assert_follows(rulers: &[LayerRuler], points: &[(f64, f64)], expected: &[(f64, f64)]) {
        let snapped = follow(rulers, 1.0, points).unwrap();
        assert_eq!(snapped.len(), expected.len());
        snapped.into_iter().zip(expected).for_each(|(a, &b)| assert_near(a, b));
    }

    #[test]
    fn radial_strokes_run_through_the_center() {
        // Also across the center to the other side
        assert_follows(
            &[ruler(LayerRulerKind::Radial, 100.0, 100.0, 0.0)],
            &[(200.0, 200.0), (310.0, 290.0), (40.0, 60.0)],
            &[(200.0, 200.0), (300.0, 300.0), (50.0, 50.0)],
        );
    }

    #[test]
    fn radial_strokes_from_the_center_follow_the_first_direction() {
        assert_follows(
            &[ruler(LayerRulerKind::Radial, 100.0, 100.0, 0.0)],
            &[(100.0, 100.0), (102.0, 101.0), (150.0, 100.0), (200.0, 130.0)],
            &[(100.0, 100.0), (102.0, 100.0), (150.0, 100.0), (200.0, 100.0)],
        );
        // From next to it, a point right behind the center says nothing about the direction
        assert_follows(
            &[ruler(LayerRulerKind::Radial, 100.0, 100.0, 0.0)],
            &[(95.0, 100.0), (101.0, 100.9), (150.0, 100.0), (200.0, 105.0)],
            &[(95.0, 100.0), (101.0, 100.0), (150.0, 100.0), (200.0, 100.0)],
        );
    }

    #[test]
    fn a_direction_wins_over_the_open_center_of_a_radial_ruler() {
        let rulers =
            [ruler(LayerRulerKind::Radial, 100.0, 100.0, 0.0), ruler(LayerRulerKind::Guide, 100.0, 100.0, 0.0)];
        assert_follows(&rulers, &[(100.0, 100.0), (200.0, 105.0)], &[(100.0, 100.0), (200.0, 100.0)]);
        assert_follows(&rulers, &[(100.0, 100.0), (200.0, 200.0)], &[(100.0, 100.0), (200.0, 200.0)]);
        // Also while the stroke is still next to the center
        assert_follows(&rulers, &[(95.0, 101.0), (104.0, 102.0)], &[(95.0, 100.0), (104.0, 100.0)]);
    }

    #[test]
    fn parallel_strokes_keep_the_angle_from_any_start() {
        assert_follows(
            &[ruler(LayerRulerKind::Parallel, 0.0, 0.0, 90.0)],
            &[(70.0, 20.0), (95.0, 400.0)],
            &[(70.0, 20.0), (70.0, 400.0)],
        );
        // Angles turn clockwise, y points down
        assert_follows(
            &[ruler(LayerRulerKind::Parallel, 0.0, 0.0, 45.0)],
            &[(0.0, 0.0), (20.0, 0.0)],
            &[(0.0, 0.0), (10.0, 10.0)],
        );
    }

    #[test]
    fn concentric_strokes_stay_on_the_ellipse_of_their_start() {
        for angle in [0.0, 30.0, 90.0] {
            let r = ruler(LayerRulerKind::Concentric, 500.0, 400.0, angle);
            let (sin, cos) = angle.to_radians().sin_cos();
            // Position on the ellipse in the axes of the ruler
            let local = |(x, y): (f64, f64)| {
                let (dx, dy) = (x - 500.0, y - 400.0);
                ((dx * cos + dy * sin) / 200.0).powi(2) + ((dy * cos - dx * sin) / 100.0).powi(2)
            };
            let start = (730.0, 450.0);
            let points =
                [start, (700.0, 700.0), (500.0, 900.0), (100.0, 400.0), (500.0, 400.0)];
            let snapped = follow(&[r], 1.0, &points).unwrap();
            assert_near(snapped[0], start);
            assert!(snapped.iter().all(|&p| (local(p) - local(start)).abs() < 1e-9), "{angle}");
        }
    }

    #[test]
    fn guides_hold_only_strokes_next_to_and_along_them() {
        let guides = [
            ruler(LayerRulerKind::Guide, 0.0, 300.0, 0.0),
            ruler(LayerRulerKind::Guide, 500.0, 0.0, 90.0),
        ];
        assert!(LayerRulerStart::new(&guides, 100.0, 320.0, 1.0).is_none());
        // The distance is measured on the screen
        assert!(LayerRulerStart::new(&guides, 100.0, 320.0, 0.5).is_some());

        assert_follows(
            &guides,
            &[(100.0, 305.0), (200.0, 330.0)],
            &[(100.0, 300.0), (200.0, 300.0)],
        );
        // Across: the start is not moved either
        let across = [(100.0, 305.0), (110.0, 400.0), (300.0, 410.0)];
        assert_follows(&guides, &across, &across);
        // At a crossing the direction picks one
        assert_follows(
            &guides,
            &[(504.0, 296.0), (510.0, 700.0)],
            &[(500.0, 296.0), (500.0, 700.0)],
        );
    }

    #[test]
    fn the_direction_of_the_stroke_picks_the_ruler() {
        let rulers = [
            ruler(LayerRulerKind::Radial, 0.0, 0.0, 0.0),
            ruler(LayerRulerKind::Concentric, 0.0, 0.0, 0.0),
        ];
        assert_follows(&rulers, &[(200.0, 0.0), (300.0, 10.0)], &[(200.0, 0.0), (300.0, 0.0)]);
        let around = follow(&rulers, 1.0, &[(200.0, 0.0), (200.0, 20.0), (0.0, 90.0)]).unwrap();
        assert_near(around[2], (0.0, 100.0));
    }

    #[test]
    fn hidden_switched_off_and_damaged_rulers_do_nothing() {
        let r = ruler(LayerRulerKind::Radial, 0.0, 0.0, 0.0);
        let rulers = [
            LayerRuler { visible: false, ..r.clone() },
            LayerRuler { snap_enabled: false, ..r.clone() },
            LayerRuler { x: f64::NAN, ..r.clone() },
            LayerRuler { y: 1e300, ..r.clone() },
        ];
        assert!(LayerRulerStart::new(&rulers, 50.0, 50.0, 1.0).is_none());
        // In the center of its ellipses
        let concentric = LayerRuler { kind: LayerRulerKind::Concentric, ..r.clone() };
        assert!(LayerRulerStart::new(&[concentric], 1.0, 2.0, 1.0).is_none());
        // No radii: still finite
        let flat = LayerRuler { kind: LayerRulerKind::Concentric, radius_x: 0.0, radius_y: 0.0, ..r };
        assert_follows(&[flat], &[(50.0, 0.0), (0.0, 70.0)], &[(50.0, 0.0), (0.0, 50.0)]);
    }
}
