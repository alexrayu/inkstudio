//! Special rulers and guides of Clip Studio Paint files.

use crate::clip_parser::{get_f64, get_i64, query_table, SqlRow};
use ink_engine::stroke::{LayerRuler, LayerRulerKind, LayerRulerScope};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

/// Rulers of one layer that are read, the rest is left out.
const MAX_LAYER_RULERS: usize = 100;

/// The same for the whole document: many layers can name the same list.
const MAX_DOCUMENT_RULERS: usize = 5000;

/// Bit of `LayerVisibility`. Only layers with rulers have it, so it is taken for "ruler shown".
const RULER_SHOWN: i64 = 4;

/// Bit of a vanishing point flag: the point is at infinity, in the direction of `ParallelAngle`.
const AT_INFINITY: i64 = 1;

/// Rulers of a document that is being opened, by the id of their layer.
#[derive(Default)]
pub struct ImportedRulers {
    pub layers: HashMap<String, Vec<LayerRuler>>,
    pub perspective: Vec<(String, Value)>,
    count: usize,
}

impl ImportedRulers {
    /// The document has one perspective ruler. A ruler that is not in use there stays off.
    pub fn take_perspective(&mut self, is_visible: impl Fn(&str) -> bool) -> Option<Value> {
        let in_use = |(id, ruler): &(String, Value)| ruler["enabled"] == true && is_visible(id);
        let used = self.perspective.iter().position(in_use);
        if self.perspective.is_empty() {
            return None;
        }
        let (_, mut ruler) = self.perspective.swap_remove(used.unwrap_or(0));
        ruler["enabled"] = used.is_some().into();
        Some(ruler)
    }
}

#[derive(Default)]
pub(crate) struct RulerTables {
    managers: HashMap<i64, SqlRow>,
    rulers: HashMap<&'static str, HashMap<i64, SqlRow>>,
}

impl RulerTables {
    pub(crate) fn read(conn: &Connection, tables: &HashSet<String>) -> Self {
        let by_id = |name: &str| -> HashMap<i64, SqlRow> {
            let rows = query_table(conn, tables, name).into_iter();
            rows.map(|row| (get_i64(&row, &["MainId"], 0), row)).collect()
        };
        let managers = by_id("SpecialRulerManager");
        if managers.is_empty() {
            return Self::default();
        }
        let names = [
            "RulerEmit",
            "RulerParallel",
            "RulerConcentricCircle",
            "RulerGuide",
            "RulerPerspective",
            "RulerVanishPoint",
        ];
        Self { managers, rulers: names.map(|name| (name, by_id(name))).into() }
    }

    /// Follows a linked list. 0 ends it, and a damaged list can lead back into itself.
    fn list(&self, table: &str, first: i64) -> Vec<&SqlRow> {
        let mut seen = HashSet::new();
        let mut rows = Vec::new();
        let mut id = first;
        while id != 0 && rows.len() < MAX_LAYER_RULERS && seen.insert(id) {
            let Some(row) = self.rulers.get(table).and_then(|t| t.get(&id)) else { break };
            rows.push(row);
            id = get_i64(row, &["NextIndex"], 0);
        }
        rows
    }

    /// Adds the rulers of a layer. Coordinates start at the offset of the layer, those of a 3D
    /// layer at its rendered image.
    pub(crate) fn add_layer(
        &self,
        layer: &SqlRow,
        id: &str,
        layer_origin: (f64, f64),
        image_origin: (i32, i32),
        out: &mut ImportedRulers,
    ) {
        if out.count >= MAX_DOCUMENT_RULERS {
            return;
        }
        let manager = get_i64(layer, &["SpecialRulerManager"], 0);
        let Some(manager) = self.managers.get(&manager).filter(|_| manager != 0) else {
            return;
        };
        let (ox, oy) = if get_i64(layer, &["Manager3DOd"], 0) != 0 {
            (image_origin.0 as f64, image_origin.1 as f64)
        } else {
            layer_origin
        };
        let visible = get_i64(layer, &["LayerVisibility"], 0) & RULER_SHOWN != 0;
        // The order of the menu in Clip Studio Paint. Files have 0 with guides, 1 with 3D layers
        // and 2 with rulers drawn by hand
        let scope = match get_i64(layer, &["RulerRange"], 2) {
            0 => LayerRulerScope::All,
            1 => LayerRulerScope::Folder,
            _ => LayerRulerScope::Layer,
        };

        let kinds = [
            (LayerRulerKind::Radial, "FirstEmit", "RulerEmit"),
            (LayerRulerKind::Parallel, "FirstParallel", "RulerParallel"),
            (LayerRulerKind::Concentric, "FirstConcentricCircle", "RulerConcentricCircle"),
            (LayerRulerKind::Guide, "FirstGuide", "RulerGuide"),
        ];
        let mut rulers = Vec::new();
        for (kind, first, table) in kinds {
            for row in self.list(table, get_i64(manager, &[first], 0)) {
                let angle = match kind {
                    LayerRulerKind::Guide if get_i64(row, &["IsHorz"], 0) != 0 => 0.0,
                    LayerRulerKind::Guide => 90.0,
                    _ => get_f64(row, &["Rotate"], 0.0),
                };
                rulers.push(LayerRuler {
                    id: format!("{table}-{}", get_i64(row, &["MainId"], 0)),
                    kind,
                    scope,
                    visible,
                    snap_enabled: get_i64(row, &["Snap"], 1) != 0,
                    locked: false,
                    x: ox + get_f64(row, &["CenterX"], 0.0),
                    y: oy + get_f64(row, &["CenterY"], 0.0),
                    angle,
                    radius_x: get_f64(row, &["RadiusX"], 100.0),
                    radius_y: get_f64(row, &["RadiusY"], 100.0),
                });
            }
        }
        // Every row counts, also those that are not used
        out.count += rulers.len();
        rulers.retain(LayerRuler::is_in_range);
        rulers.truncate(MAX_LAYER_RULERS);
        if !rulers.is_empty() {
            out.layers.insert(id.to_string(), rulers);
        }

        // The perspective ruler works on all layers here, so one with a smaller range stays off
        let is_in_use = visible && scope == LayerRulerScope::All;
        for row in self.list("RulerPerspective", get_i64(manager, &["FirstPerspective"], 0)) {
            let points = self.list("RulerVanishPoint", get_i64(row, &["FirstVanishIndex"], 0));
            out.count += 1 + points.len();
            if let Some(ruler) = perspective_ruler(row, &points, (ox, oy), is_in_use) {
                out.perspective.push((id.to_string(), ruler));
            }
        }
    }
}

/// `PerspectiveRuler` in `src/types/perspective.ts`. It has upright verticals and a level horizon,
/// so points at infinity in other directions are not supported.
fn perspective_ruler(
    row: &SqlRow,
    points: &[&SqlRow],
    (ox, oy): (f64, f64),
    enabled: bool,
) -> Option<Value> {
    let is_infinite = |p: &&&SqlRow| get_i64(p, &["Flag"], 0) & AT_INFINITY != 0;
    let (mut level, mut upright) = (0, 0);
    for point in points.iter().filter(is_infinite) {
        let angle = get_f64(point, &["ParallelAngle"], 0.0).rem_euclid(180.0);
        if angle.min(180.0 - angle) < 0.01 {
            level += 1;
        } else if (angle - 90.0).abs() < 0.01 {
            upright += 1;
        } else {
            return None;
        }
    }
    let mut finite: Vec<(f64, f64)> = points
        .iter()
        .filter(|p| !is_infinite(p))
        .map(|p| {
            let (x, y) = (get_f64(p, &["VanishPointX"], 0.0), get_f64(p, &["VanishPointY"], 0.0));
            (ox + x, oy + y)
        })
        .collect();
    if finite.iter().any(|&(x, y)| !(x.abs() <= 1e7 && y.abs() <= 1e7)) {
        return None;
    }

    // The horizon runs through the two points on the flattest line, the third is above or below
    if finite.len() == 3 {
        let slope = |a: (f64, f64), b: (f64, f64)| (a.1 - b.1).abs().atan2((a.0 - b.0).abs());
        let third = (0..3).min_by(|&i, &j| {
            let of = |k: usize| slope(finite[(k + 1) % 3], finite[(k + 2) % 3]);
            of(i).total_cmp(&of(j))
        })?;
        let point = finite.remove(third);
        finite.push(point);
    }
    if finite.len() >= 2 && finite[0].0 > finite[1].0 {
        finite.swap(0, 1);
    }

    let (kind, labels): (_, &[&str]) = match (finite.len(), level, upright) {
        (1, 0..=1, 0..=1) => ("1-point", &["VP1"]),
        (2, 0, 0..=1) => ("2-point", &["VP1 (Left)", "VP2 (Right)"]),
        (3, 0, 0) => ("3-point", &["VP1 (Left)", "VP2 (Right)", "VP3 (Vertical)"]),
        _ => return None,
    };
    let vps: Vec<Value> = finite
        .iter()
        .zip(labels.iter().zip(["#06b6d4", "#a855f7", "#f97316"]))
        .enumerate()
        .map(|(i, (&(x, y), (label, color)))| {
            json!({ "id": format!("vp{}", i + 1), "x": x, "y": y, "label": label, "color": color })
        })
        .collect();
    Some(json!({
        "id": format!("RulerPerspective-{}", get_i64(row, &["MainId"], 0)),
        "type": kind,
        "enabled": enabled,
        "locked": false,
        "snapEnabled": true,
        "vps": vps,
        "horizonAngle": 0,
        "guideRayCount": 8,
        "grid": { "enabled": false, "density": 16, "plane": "ground", "opacity": 0.25 },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clip_parser::{get_table_names, tests::clip_from_sql};

    const SCHEMA: &str = "
        ALTER TABLE Layer ADD COLUMN SpecialRulerManager INTEGER;
        ALTER TABLE Layer ADD COLUMN RulerRange INTEGER;
        ALTER TABLE Layer ADD COLUMN Manager3DOd INTEGER;
        ALTER TABLE Layer ADD COLUMN LayerRenderOffscrOffsetX INTEGER;
        ALTER TABLE Layer ADD COLUMN LayerRenderOffscrOffsetY INTEGER;
        CREATE TABLE SpecialRulerManager (MainId, FirstParallel, FirstEmit, FirstConcentricCircle, FirstGuide, FirstPerspective);
        CREATE TABLE RulerParallel (MainId, NextIndex, Snap, Rotate, CenterX, CenterY);
        CREATE TABLE RulerEmit (MainId, NextIndex, Snap, CenterX, CenterY);
        CREATE TABLE RulerConcentricCircle (MainId, NextIndex, Snap, RadiusX, RadiusY, Rotate, CenterX, CenterY);
        CREATE TABLE RulerGuide (MainId, NextIndex, Snap, IsHorz, CenterX, CenterY);
        CREATE TABLE RulerPerspective (MainId, NextIndex, FirstVanishIndex);
        CREATE TABLE RulerVanishPoint (MainId, NextIndex, Flag, VanishPointX, VanishPointY, ParallelAngle);";

    fn open(sql: &str) -> ink_engine::document::Document {
        let bytes = clip_from_sql(&format!("{SCHEMA}{sql}"));
        let parsed = crate::clip_parser::parse_clip_assembled(&bytes).unwrap();
        crate::native_docs::hydrate_assembled_document(parsed, "d", "n", 10).0
    }

    fn rulers<'a>(doc: &'a ink_engine::document::Document, name: &str) -> &'a [LayerRuler] {
        let layer = doc.layers.iter().find(|l| l.meta.name == name).unwrap();
        layer.meta.rulers.as_deref().unwrap_or_default()
    }

    #[test]
    fn every_kind_is_read_at_the_offset_of_its_layer() {
        let doc = open(
            "UPDATE Layer SET LayerOffsetX = 30, LayerOffsetY = -20, LayerRenderOffscrOffsetX = 7,
                LayerVisibility = 5, SpecialRulerManager = 1, RulerRange = 2 WHERE MainId = 3;
            INSERT INTO SpecialRulerManager VALUES (1, 4, 1, 6, 8, 0);
            INSERT INTO RulerEmit VALUES (1, 2, 1, 100.5, 200), (2, 0, 0, 10, 20);
            INSERT INTO RulerParallel VALUES (4, 0, 1, 90, 1, 2);
            INSERT INTO RulerConcentricCircle VALUES (6, 0, 1, 50, 25, 30, 3, 4);
            INSERT INTO RulerGuide VALUES (8, 9, 1, 1, 0, 60), (9, 0, 1, 0, 70, 0);",
        );
        let all = rulers(&doc, "Ink");
        let short: Vec<_> = all.iter().map(|r| (r.kind, r.x, r.y, r.angle, r.snap_enabled)).collect();
        use LayerRulerKind::*;
        assert_eq!(
            short,
            [
                (Radial, 130.5, 180.0, 0.0, true),
                (Radial, 40.0, 0.0, 0.0, false),
                (Parallel, 31.0, -18.0, 90.0, true),
                (Concentric, 33.0, -16.0, 30.0, true),
                (Guide, 30.0, 40.0, 0.0, true),
                (Guide, 100.0, -20.0, 90.0, true),
            ]
        );
        assert_eq!((all[3].radius_x, all[3].radius_y), (50.0, 25.0));
        assert!(all.iter().all(|r| r.visible && r.scope == LayerRulerScope::Layer));
        assert!(rulers(&doc, "Paper").is_empty());
    }

    #[test]
    fn rulers_of_3d_layers_start_at_the_rendered_image() {
        let doc = open(
            "UPDATE Layer SET LayerOffsetX = 300, LayerOffsetY = 40, LayerRenderOffscrOffsetX = -300,
                LayerRenderOffscrOffsetY = -40, Manager3DOd = 1, SpecialRulerManager = 1,
                RulerRange = 1 WHERE MainId = 3;
            INSERT INTO SpecialRulerManager VALUES (1, 0, 1, 0, 0, 0);
            INSERT INTO RulerEmit VALUES (1, 0, 1, 256, 128);",
        );
        let r = &rulers(&doc, "Ink")[0];
        assert_eq!((r.x, r.y, r.visible), (256.0, 128.0, false));
        assert_eq!(r.scope, LayerRulerScope::Folder);
    }

    #[test]
    fn damaged_ruler_data_does_not_stop_the_import() {
        // A list that leads back into itself, a missing row, and text in place of numbers
        let doc = open(
            "UPDATE Layer SET SpecialRulerManager = 1, RulerRange = 77 WHERE MainId = 3;
            INSERT INTO SpecialRulerManager VALUES (1, 0, 1, 0, 'x', 5);
            INSERT INTO RulerEmit VALUES (1, 2, 1, 'a', 9e999), (2, 3, NULL, 5, 5), (3, 1, 1, 1e300, 5);
            INSERT INTO RulerParallel VALUES (NULL, 0, 1, 0, 1, 1);
            INSERT INTO SpecialRulerManager VALUES (NULL, 0, 1, 0, 0, 0);
            INSERT INTO RulerPerspective VALUES (5, 5, 5);
            INSERT INTO RulerVanishPoint VALUES (5, 5, 16, 1, 1, 0);",
        );
        let all = rulers(&doc, "Ink");
        assert_eq!(all.len(), 2);
        assert!(rulers(&doc, "Paper").is_empty());
        assert_eq!((all[0].x, all[0].y, all[0].scope), (0.0, 0.0, LayerRulerScope::Layer));

        // Many layers that name the same long list
        let ids = (1..=200).map(|i| format!("({i}, {}, 1, 0, 0)", i % 200 + 1)).collect::<Vec<_>>();
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(&format!(
            "CREATE TABLE SpecialRulerManager (MainId, FirstEmit);
            INSERT INTO SpecialRulerManager VALUES (1, 1);
            CREATE TABLE RulerEmit (MainId, NextIndex, Snap, CenterX, CenterY);
            INSERT INTO RulerEmit VALUES {};
            INSERT INTO SpecialRulerManager VALUES (2, 0);
            ALTER TABLE SpecialRulerManager ADD COLUMN FirstPerspective;
            UPDATE SpecialRulerManager SET FirstPerspective = MainId - 1;
            CREATE TABLE RulerPerspective (MainId, NextIndex, FirstVanishIndex);
            INSERT INTO RulerPerspective SELECT MainId, NextIndex, 1 FROM RulerEmit;
            CREATE TABLE RulerVanishPoint (MainId, NextIndex, Flag, ParallelAngle);
            INSERT INTO RulerVanishPoint SELECT MainId, NextIndex, 17, 45 FROM RulerEmit;",
            ids.join(", ")
        ))
        .unwrap();
        let tables = RulerTables::read(&conn, &get_table_names(&conn));
        let layer = SqlRow::from([("SpecialRulerManager".to_string(), 1i64.into())]);
        let mut out = ImportedRulers::default();
        for id in 0..4096 {
            tables.add_layer(&layer, &id.to_string(), (0.0, 0.0), (0, 0), &mut out);
        }
        assert!(out.layers.values().all(|r| r.len() == MAX_LAYER_RULERS));
        assert_eq!(out.layers.len(), MAX_DOCUMENT_RULERS / MAX_LAYER_RULERS);
        // Also when they name rulers that are not supported
        let layer = SqlRow::from([("SpecialRulerManager".to_string(), 2i64.into())]);
        let mut out = ImportedRulers::default();
        tables.add_layer(&layer, "a", (0.0, 0.0), (0, 0), &mut out);
        assert!(out.count >= MAX_DOCUMENT_RULERS && out.perspective.is_empty());

        let conn = Connection::open_in_memory().unwrap();
        assert!(RulerTables::read(&conn, &get_table_names(&conn)).managers.is_empty());
    }

    fn perspective(visibility: i64, range: i64, points: &str) -> Option<Value> {
        let doc = open(&format!(
            "UPDATE Layer SET LayerOffsetX = 10, SpecialRulerManager = 1, RulerRange = {range},
                LayerVisibility = {visibility} WHERE MainId = 3;
            INSERT INTO SpecialRulerManager VALUES (1, 0, 0, 0, 0, 1);
            INSERT INTO RulerPerspective VALUES (1, 0, 1);
            INSERT INTO RulerVanishPoint VALUES {points};"
        ));
        doc.perspective_ruler
    }

    #[test]
    fn perspective_rulers_become_the_ruler_of_the_document() {
        let one = "(1, 2, 17, 0, 0, 0), (2, 3, 16, 200, 90, 0), (3, 0, 17, 0, 0, -90)";
        let ruler = perspective(5, 0, one).unwrap();
        assert_eq!((&ruler["type"], &ruler["enabled"]), (&json!("1-point"), &json!(true)));
        assert_eq!((&ruler["vps"][0]["x"], &ruler["vps"][0]["y"]), (&json!(210.0), &json!(90.0)));

        let two = "(1, 2, 16, 900, 90, 0), (2, 3, 16, -400, 90, 0), (3, 0, 17, 0, 0, 90)";
        let ruler = perspective(5, 0, two).unwrap();
        assert_eq!(ruler["type"], "2-point");
        assert_eq!((&ruler["vps"][0]["x"], &ruler["vps"][1]["x"]), (&json!(-390.0), &json!(910.0)));

        let three = "(1, 2, 16, 200, 5000, 0), (2, 3, 16, 900, 90, 0), (3, 0, 16, -400, 95, 0)";
        let ruler = perspective(5, 0, three).unwrap();
        assert_eq!(ruler["type"], "3-point");
        let xs = [0, 1, 2].map(|i| ruler["vps"][i]["x"].as_f64().unwrap());
        assert_eq!(xs, [-390.0, 910.0, 210.0]);

        // Hidden ruler, hidden layer, smaller range: kept, but off
        for (visibility, range) in [(1, 0), (4, 0), (5, 1), (5, 2)] {
            assert_eq!(perspective(visibility, range, one).unwrap()["enabled"], false);
        }
        // A tilted view has no counterpart
        let tilted = "(1, 2, 17, 0, 0, 20), (2, 3, 16, 200, 90, 0), (3, 0, 17, 0, 0, 110)";
        assert_eq!(perspective(5, 0, tilted), None);
    }
}
