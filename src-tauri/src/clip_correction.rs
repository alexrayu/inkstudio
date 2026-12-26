//! Clip Studio correction layers (`Layer.FilterLayerInfo`) as adjustment layers.
//!
//! Layout, big endian: u32 kind, u32 size, settings. Format notes and measured rules:
//! docs/validation/V6b-generated-layers.md in github.com/nanikasheila/CLIP_STUDIO_PAINT_Format.

use ink_engine::compositor::lut::{build_gradient_map_lut, build_monotonic_cubic_spline_lut};
use serde_json::{json, Value};

type Point = (f64, f64);
/// Output of a channel for each input value.
type Table = [f64; 256];

const MAX_CURVE_POINTS: usize = 32;
const MAX_GRADIENT_STOPS: usize = 256;
/// Points of a fitted curve or gradient. Only noise and many hard steps need more.
const MAX_FITTED_POINTS: usize = 64;
/// Settings that still differ by more levels with all points are left out.
const MAX_FIT_ERROR: f64 = 4.0;

fn u32_at(data: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(data.get(at..at + 4)?.try_into().ok()?))
}

fn u16_at(data: &[u8], at: usize) -> Option<f64> {
    Some(f64::from(u16::from_be_bytes(data.get(at..at + 2)?.try_into().ok()?)))
}

/// The settings in the form of `LayerNodeMeta::adjustment_data`, `None` for unknown or damaged ones.
pub fn parse_correction(info: &[u8]) -> Option<Value> {
    let data = info.get(8..)?;
    let int = |i: usize| u32_at(data, 4 * i).map(|v| f64::from(v as i32));
    Some(match u32_at(info, 0)? {
        1 => brightness_contrast(int(0)?, int(1)?)?,
        2 => levels(data)?,
        3 => {
            let [rgb, r, g, b] = [0, 1, 2, 3].map(|slot| curve_table(data, slot));
            curves([rgb?, r?, g?, b?])?
        }
        // Brightening and saturating differ slightly from the app's HSL formula, which is the
        // closest it has. Darkening alone is exact as a line. With a shift of hue or saturation the
        // app would darken light tints to strong colors.
        4 => match [int(0)?, int(1)?, int(2)?] {
            [0.0, 0.0, value] if value < 0.0 => {
                let scale = 1.0 + value.max(-100.0) / 100.0;
                all_channels(table(|v| v * scale))?
            }
            [_, _, value] if value < 0.0 => return None,
            [hue, saturation, value] => json!({
                "type": "hue-saturation", "hue": hue, "saturation": saturation, "luminosity": value
            }),
        },
        5 => {
            let mut v = [0.0; 10];
            for (i, v) in v.iter_mut().enumerate() {
                *v = int(i)?.clamp(-100.0, 100.0);
            }
            let ranges = [[v[1], v[2], v[3]], [v[4], v[5], v[6]], [v[7], v[8], v[9]]];
            let balance = if v[0] != 0.0 { balance_preserving } else { balance };
            let [r, g, b] = [0, 1, 2].map(|c| balance(c, ranges));
            curves([table(|v| v), r, g, b])?
        }
        6 => json!({ "type": "reverse-gradient" }),
        7 => match int(0)?.clamp(2.0, 256.0) {
            2.0 => json!({ "type": "posterization", "levels": 2 }),
            // More steps than a curve of the app can hold
            n if n > 28.0 => return None,
            // The app's steps have other widths
            n => all_channels(table(|v| (v * n / 256.0).floor() * 255.0 / (n - 1.0)))?,
        },
        8 => json!({ "type": "binarization", "threshold": int(0)?.clamp(0.0, 255.0) }),
        9 => gradient_map(data)?,
        _ => return None,
    })
}

fn table(f: impl Fn(f64) -> f64) -> Table {
    std::array::from_fn(|v| f(v as f64).clamp(0.0, 255.0))
}

/// The positions that a greedy search needs to stay within one level: it starts with both ends and
/// adds the worst one. `None` if they do not get near.
fn fit(error: impl Fn(&[usize]) -> [f64; 256]) -> Option<Vec<usize>> {
    let mut at = vec![0, 255];
    loop {
        let errors = error(&at);
        let worst = (0..256).max_by(|&a, &b| errors[a].total_cmp(&errors[b])).unwrap_or(0);
        match at.binary_search(&worst) {
            Err(place) if errors[worst] > 1.0 && at.len() < MAX_FITTED_POINTS => at.insert(place, worst),
            _ => return (errors[worst] <= MAX_FIT_ERROR).then_some(at),
        }
    }
}

/// Curves for all channels, red, green and blue, within one level of the tables.
fn curves(mut tables: [Table; 4]) -> Option<Value> {
    // The curve for all channels works on the result of the others, and a steep one would magnify
    // their error: it becomes a part of them
    let all = tables[0];
    let same = table(|v| v);
    let steep = all.windows(2).any(|pair| (pair[1] - pair[0]).abs() > 2.0);
    if steep && tables[1..].iter().any(|channel| *channel != same) {
        tables = tables.map(|channel| channel.map(|v| all[v.round() as usize]));
        tables[0] = same;
    }
    let [rgb, r, g, b] = tables.map(|table| {
        let table = table.map(f64::round);
        let points = |at: &[usize]| at.iter().map(|&x| (x as f64, table[x])).collect::<Vec<Point>>();
        let at = fit(|at| {
            let lut = build_monotonic_cubic_spline_lut(&points(at));
            std::array::from_fn(|x| (f64::from(lut[x]) - table[x]).abs())
        })?;
        Some(points(&at))
    });
    Some(json!({ "type": "curves", "curves": { "rgb": rgb?, "r": r?, "g": g?, "b": b? } }))
}

fn all_channels(all: Table) -> Option<Value> {
    let same = table(|v| v);
    curves([all, same, same, same])
}

/// Clip Studio scales by k around the middle and adds the brightness before (contrast > 0) or after
/// that. The app has another scale for both values, so they are converted to give the same line.
fn brightness_contrast(brightness: f64, contrast: f64) -> Option<Value> {
    let brightness = brightness.clamp(-100.0, 100.0);
    let c = contrast.clamp(-100.0, 100.0) / 100.0;
    if c >= 1.0 {
        return all_channels(table(|v| if v + brightness > 127.5 { 255.0 } else { 0.0 }));
    }
    let k = if c > 0.0 { 1.0 / (1.0 - c) } else { 1.0 + c };
    let offset = if c > 0.0 { brightness } else { brightness / k };
    // The app's factor is 259 (x + 255) / (255 (259 - x)) with x = 2.55 * contrast
    let x = 259.0 * 255.0 * (k - 1.0) / (255.0 * k + 259.0);
    let round = |v: f64| (v * 10.0).round() / 10.0;
    let (app_brightness, app_contrast) = (round(offset / 2.55), round(x / 2.55));
    // Beyond the app's range, also for k = 0. A strong contrast magnifies the rounding.
    if !(app_brightness.abs() <= 100.0) || c.abs() > 0.8 {
        return all_channels(table(|v| {
            let v = if c > 0.0 { v + brightness } else { v };
            (v - 127.5) * k + 127.5 + if c > 0.0 { 0.0 } else { brightness }
        }));
    }
    Some(json!({ "type": "brightness-contrast", "brightness": app_brightness, "contrast": app_contrast }))
}

/// Per slot (all channels, red, green, blue): input black, gamma point, input white, output black,
/// output white. The app's levels hold one slot, several become curves.
fn levels(data: &[u8]) -> Option<Value> {
    let slot = |s: usize| -> Option<[f64; 5]> {
        let v = |i: usize| u16_at(data, s * 10 + 2 * i).map(|v| v / 257.0);
        Some([v(0)?, v(1)?, v(2)?, v(3)?, v(4)?])
    };
    let slots = [slot(0)?, slot(1)?, slot(2)?, slot(3)?];
    let exponent = |[black, middle, white, ..]: [f64; 5]| {
        let t = ((middle - black) / (white - black).max(1e-6)).clamp(1e-6, 1.0 - 1e-6);
        0.5f64.ln() / t.ln()
    };
    let changed = |s: &[f64; 5]| {
        s[0] > 0.0 || s[2] < 255.0 || s[3] > 0.0 || s[4] < 255.0 || (exponent(*s) - 1.0).abs() > 0.01
    };
    let mut used = (0..4).filter(|&i| changed(&slots[i]));
    let (first, more) = (used.next().unwrap_or(0), used.next().is_some());
    let [black, _, white, out_black, out_white] = slots[first];
    let gamma = 1.0 / exponent(slots[first]);
    // The app's levels are whole numbers. Rounding others would show in a narrow range.
    let whole = slots[first].iter().enumerate().all(|(i, v)| i == 1 || (v - v.round()).abs() < 0.05);
    if !more && whole && (0.1..=9.99).contains(&gamma) && black + 1.0 <= white {
        return Some(json!({
            "type": "levels", "channel": (["rgb", "r", "g", "b"][first]),
            "blackPoint": black.round(), "whitePoint": white.round(),
            "gamma": (gamma * 100.0).round() / 100.0,
            "outputMin": out_black.round(), "outputMax": out_white.round(),
        }));
    }
    curves(slots.map(|s| {
        table(|v| {
            if !changed(&s) {
                return v;
            }
            let t = ((v - s[0]) / (s[2] - s[0]).max(1e-6)).clamp(0.0, 1.0);
            s[3] + t.powf(exponent(s)) * (s[4] - s[3])
        })
    }))
}

/// Color balance of a channel from its shadows, midtones and highlights, fitted to exports.
fn balance(channel: usize, ranges: [[f64; 3]; 3]) -> Table {
    let [s, m, h] = ranges.map(|range| range[channel]);
    let mut log_gamma = if s > 0.0 { -0.002_25 * s } else { -0.0034 * s + 3.4e-6 * s * s };
    log_gamma += if m > 0.0 { -0.0055 * m } else { -0.004_66 * m + 1.88e-5 * m * m };
    log_gamma += if h > 0.0 { -0.003_31 * h } else { -0.0024 * h };
    let black = if s < 0.0 { -s * (0.99 + 0.000_32 * s) } else { 0.0 };
    let white = 255.0 - 0.9575 * h.max(0.0);
    table(|v| 255.0 * ((v - black) / (white - black)).clamp(0.0, 1.0).powf(log_gamma.exp()))
}

/// Color balance with "preserve luminosity": a shift moves the other channels the opposite way.
fn balance_preserving(channel: usize, [shadows, midtones, highlights]: [[f64; 3]; 3]) -> Table {
    let sum = |range: [f64; 3], sign: f64| -> f64 {
        (0..3).map(|i| (if i == channel { sign } else { -sign } * range[i]).max(0.0)).sum()
    };
    let black = sum(shadows, -1.0).min(254.0);
    let white = (255.0 - sum(highlights, 1.0)).max(black + 1.0);
    let mean = midtones.iter().sum::<f64>() / 3.0;
    let gamma = (-0.0064 * (midtones[channel] - mean)).exp();
    table(|v| 255.0 * ((v - black) / (white - black)).clamp(0.0, 1.0).powf(gamma))
}

/// A slot holds u16 count and 32 points of u16 x, y.
fn curve_table(data: &[u8], slot: usize) -> Option<Table> {
    let at = slot * (2 + 4 * MAX_CURVE_POINTS);
    let count = u16_at(data, at)? as usize;
    if count == 1 || count > MAX_CURVE_POINTS {
        return None;
    }
    let polygon = (0..count)
        .map(|i| Some((u16_at(data, at + 2 + 4 * i)? / 257.0, u16_at(data, at + 4 + 4 * i)? / 257.0)))
        .collect::<Option<Vec<Point>>>()?;
    if polygon.is_empty() {
        return Some(table(|v| v));
    }
    let spline = spline(polygon);
    Some(table(|v| value_at(&spline, v)))
}

/// Points along the curve that Clip Studio draws for a control polygon, a quadratic B-spline.
fn spline(mut polygon: Vec<Point>) -> Vec<Point> {
    const STEPS: usize = 32;
    for i in 1..polygon.len() {
        polygon[i].0 = polygon[i].0.max(polygon[i - 1].0);
    }
    let count = polygon.len();
    if count < 3 {
        return polygon;
    }
    let middle = |a: Point, b: Point| ((a.0 + b.0) / 2.0, (a.1 + b.1) / 2.0);
    let mut points = vec![polygon[0]];
    for i in 1..count - 1 {
        let start = if i == 1 { polygon[0] } else { middle(polygon[i - 1], polygon[i]) };
        let end = if i == count - 2 { polygon[count - 1] } else { middle(polygon[i], polygon[i + 1]) };
        points.extend((1..=STEPS).map(|step| {
            let t = step as f64 / STEPS as f64;
            let (a, b, c) = ((1.0 - t).powi(2), 2.0 * t * (1.0 - t), t * t);
            (
                a * start.0 + b * polygon[i].0 + c * end.0,
                a * start.1 + b * polygon[i].1 + c * end.1,
            )
        }));
    }
    points
}

/// Height at `x` of a line through `points`, which are sorted and not empty.
fn value_at(points: &[Point], x: f64) -> f64 {
    let next = points.partition_point(|p| p.0 < x);
    if next == 0 {
        return points[0].1;
    }
    let Some(b) = points.get(next) else {
        return points[next - 1].1;
    };
    let a = points[next - 1];
    a.1 + (b.1 - a.1) * (x - a.0) / (b.0 - a.0)
}

struct Stop {
    position: f64,
    color: [f64; 3],
    /// The mix with the next stop, if it has its own curve
    curve: Option<Vec<Point>>,
}

/// Header: u32 total size, header size, stop size, stop count, 16 and, in long headers, the way of
/// mixing and the luminance correction. A stop holds three full-range u32 colors, opacity, flags,
/// a position up to 0x8000 and a count of curve points. The points follow the stops as f64 pairs.
fn gradient_map(data: &[u8]) -> Option<Value> {
    let (header, stop_size) = (u32_at(data, 4)? as usize, u32_at(data, 8)? as usize);
    let count = u32_at(data, 12)? as usize;
    if stop_size < 28 || count == 0 || count > MAX_GRADIENT_STOPS {
        return None;
    }
    let (mixing, correction) = if header >= 24 { (u32_at(data, 20)?, u32_at(data, 24)?) } else { (0, 0) };
    if mixing > 3 {
        return None;
    }
    let stops_at = header.checked_add(4)?;
    let mut curve_at = stops_at.checked_add(count.checked_mul(stop_size)?)?;
    let mut stops = Vec::with_capacity(count);
    for i in 0..count {
        let at = stops_at + i * stop_size;
        let stop = data.get(at..at.checked_add(28)?)?;
        // The app's gradient maps have no transparency
        if stop[12] != 255 {
            return None;
        }
        let mut curve = None;
        if u32_at(stop, 16)? & 0x10 != 0 {
            let points = u32_at(stop, 24)? as usize;
            if !(2..=MAX_CURVE_POINTS).contains(&points) {
                return None;
            }
            let bytes = data.get(curve_at..curve_at.checked_add(16 * points)?)?;
            curve_at += 16 * points;
            let values: Vec<f64> =
                bytes.as_chunks::<8>().0.iter().map(|v| f64::from_be_bytes(*v).clamp(0.0, 1.0)).collect();
            if values.iter().any(|v| v.is_nan()) {
                return None;
            }
            curve = Some(spline(values.as_chunks::<2>().0.iter().map(|p| (p[0], p[1])).collect()));
        }
        stops.push(Stop {
            position: (f64::from(u32_at(stop, 20)?) / 32768.0).clamp(0.0, 1.0),
            color: [stop[0], stop[4], stop[8]].map(f64::from),
            curve,
        });
    }
    stops.sort_by(|a, b| a.position.total_cmp(&b.position));

    let app_stop = |position: f64, [r, g, b]: [u8; 3]| {
        json!({ "position": position, "color": format!("#{r:02x}{g:02x}{b:02x}") })
    };
    // Clip Studio blends two stops along an S curve, like the app's smooth interpolation
    if mixing == 0 && stops.iter().all(|s| s.curve.is_none()) {
        let stops: Vec<_> = stops.iter().map(|s| app_stop(s.position, s.color.map(|v| v as u8))).collect();
        return Some(json!({ "type": "gradient-map", "stops": stops, "interpolation": "smooth" }));
    }
    // The layer data passes through the interface, and reading more digits back can change the last bit
    let position = |i: usize| (i as f64 / 255.0 * 1e6).round() / 1e6;
    let colors: Vec<[u8; 3]> =
        (0..256).map(|i| gradient_color(&stops, i as f64 / 255.0, mixing, correction)).collect();
    let at = fit(|at| {
        let stops: Vec<_> = at.iter().map(|&i| (position(i), colors[i])).collect();
        let lut = build_gradient_map_lut(&stops, false);
        std::array::from_fn(|i| {
            (0..3).map(|c| f64::from(lut[4 * i + c].abs_diff(colors[i][c]))).fold(0.0, f64::max)
        })
    })?;
    let stops: Vec<_> = at.iter().map(|&i| app_stop(position(i), colors[i])).collect();
    Some(json!({ "type": "gradient-map", "stops": stops, "interpolation": "linear" }))
}

/// Mixing 0 blends the stored values, 1 like pigments, 2 in Oklab and 3 in linear light.
fn gradient_color(stops: &[Stop], t: f64, mixing: u32, correction: u32) -> [u8; 3] {
    const S_CURVE: [Point; 4] = [(0.0, 0.0), (0.25, 0.1), (0.75, 0.9), (1.0, 1.0)];
    let to_u8 = |c: [f64; 3]| c.map(|v| v.round().clamp(0.0, 255.0) as u8);
    let next = stops.partition_point(|s| s.position < t);
    let (Some(a), Some(b)) = (next.checked_sub(1).map(|i| &stops[i]), stops.get(next)) else {
        return to_u8(stops[next.min(stops.len() - 1)].color);
    };
    let along = (t - a.position) / (b.position - a.position);
    let mut k = match &a.curve {
        Some(curve) => value_at(curve, along),
        None => value_at(&spline(S_CURVE.to_vec()), along),
    };
    let into = |c: [f64; 3]| {
        let linear = c.map(|v| to_linear(v / 255.0));
        match mixing {
            1 | 2 => oklab(linear),
            3 => linear,
            _ => c,
        }
    };
    let (from, to) = (into(a.color), into(b.color));
    if mixing == 1 {
        // The darker color weighs more, less so with a higher luminance correction
        let weight = (0.195 + 0.104 * f64::from(correction)).min(1.0).powf(to[0] - from[0]);
        k = k * weight / ((1.0 - k) + k * weight);
    }
    let mixed = std::array::from_fn(|c| from[c] + (to[c] - from[c]) * k);
    to_u8(match mixing {
        1 | 2 => from_oklab(mixed).map(|v| 255.0 * from_linear(v)),
        3 => mixed.map(|v| 255.0 * from_linear(v)),
        _ => mixed,
    })
}

fn to_linear(c: f64) -> f64 {
    if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
}

fn from_linear(c: f64) -> f64 {
    if c <= 0.003_130_8 { 12.92 * c } else { 1.055 * c.powf(1.0 / 2.4) - 0.055 }
}

fn oklab([r, g, b]: [f64; 3]) -> [f64; 3] {
    let l = (0.412_221_470_8 * r + 0.536_332_536_3 * g + 0.051_445_992_9 * b).cbrt();
    let m = (0.211_903_498_2 * r + 0.680_699_545_1 * g + 0.107_396_956_6 * b).cbrt();
    let s = (0.088_302_461_9 * r + 0.281_718_837_6 * g + 0.629_978_700_5 * b).cbrt();
    [
        0.210_454_255_3 * l + 0.793_617_785_0 * m - 0.004_072_046_8 * s,
        1.977_998_495_1 * l - 2.428_592_205_0 * m + 0.450_593_709_9 * s,
        0.025_904_037_1 * l + 0.782_771_766_2 * m - 0.808_675_766_0 * s,
    ]
}

fn from_oklab([l, a, b]: [f64; 3]) -> [f64; 3] {
    let x = (l + 0.396_337_777_4 * a + 0.215_803_757_3 * b).powi(3);
    let y = (l - 0.105_561_345_8 * a - 0.063_854_172_8 * b).powi(3);
    let z = (l - 0.089_484_177_5 * a - 1.291_485_548_0 * b).powi(3);
    [
        4.076_741_662_1 * x - 3.307_711_591_3 * y + 0.230_969_929_2 * z,
        -1.268_438_004_6 * x + 2.609_757_401_1 * y - 0.341_319_396_5 * z,
        -0.004_196_086_3 * x - 0.703_418_614_7 * y + 1.707_614_701_0 * z,
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use ink_engine::document::LayerNodeMeta;
    use ink_engine::io::compositor_cpu::CompiledAdjustment;
    use std::collections::HashSet;

    fn info(kind: u32, settings: &[u8]) -> Vec<u8> {
        [&kind.to_be_bytes()[..], &(settings.len() as u32).to_be_bytes(), settings].concat()
    }

    fn ints(values: &[i32]) -> Vec<u8> {
        values.iter().flat_map(|v| v.to_be_bytes()).collect()
    }

    /// Color of a pixel under the imported layer.
    fn apply(kind: u32, settings: &[u8], [r, g, b]: [u8; 3]) -> [u8; 3] {
        let mut meta = LayerNodeMeta::new_raster("a", "a");
        meta.adjustment_data = Some(parse_correction(&info(kind, settings)).expect("settings"));
        let mut px = [r, g, b, 255];
        let normal = ink_engine::document::BlendMode::Normal;
        CompiledAdjustment::from_meta(&meta).unwrap().apply_to_tile(&mut px, 1.0, normal, None, None);
        [px[0], px[1], px[2]]
    }

    fn curves(slots: [&[(u16, u16)]; 4]) -> Vec<u8> {
        let mut out = Vec::new();
        for points in slots {
            out.extend((points.len() as u16).to_be_bytes());
            for i in 0..32 {
                let (x, y) = points.get(i).copied().unwrap_or_default();
                out.extend((x * 257).to_be_bytes());
                out.extend((y * 257).to_be_bytes());
            }
        }
        out
    }

    /// A gradient map: way of mixing, correction and stops of gray, flags and position.
    fn gradient(mixing: i32, correction: i32, stops: &[(u8, u32, u32)], curve: &[f64]) -> Vec<u8> {
        let mut out = ints(&[0, 24, 28, stops.len() as i32, 16, mixing, correction]);
        for &(gray, flags, position) in stops {
            let gray = u32::from(gray) * 0x0101_0101;
            for v in [gray, gray, gray, u32::MAX, flags, position, curve.len() as u32 / 2] {
                out.extend(v.to_be_bytes());
            }
        }
        out.extend(curve.iter().flat_map(|v| v.to_be_bytes()));
        out
    }

    fn near(got: [u8; 3], want: [u8; 3], tolerance: u8) {
        assert!(got.iter().zip(want).all(|(a, b)| a.abs_diff(b) <= tolerance), "{got:?}, not {want:?}");
    }

    // Expected values of Clip Studio exports are quoted from the format notes
    #[test]
    fn brightness_and_contrast_follow_clip_studio() {
        let gray = |b, c, v| apply(1, &ints(&[b, c]), [v; 3])[0] as i32;
        assert!((gray(-20, 40, 127) - 93).abs() <= 2);
        for (b, c) in [(0, 0), (40, 50), (-30, 0), (0, -50), (20, -40), (0, 80), (50, -100), (50, -90), (30, 95)] {
            for v in [0, 60, 128, 200, 255] {
                let (b1, c1, v1) = (f64::from(b), f64::from(c) / 100.0, f64::from(v));
                let want = if c > 0 {
                    (v1 + b1 - 127.5) / (1.0 - c1) + 127.5
                } else {
                    (v1 - 127.5) * (1.0 + c1) + 127.5 + b1
                };
                let got = gray(b, c, v);
                assert!((f64::from(got) - want.clamp(0.0, 255.0)).abs() <= 3.0, "{b} {c} {v}: {got}, {want}");
            }
        }
    }

    #[test]
    fn curves_follow_the_control_polygon() {
        let line: &[(u16, u16)] = &[(0, 0), (255, 255)];
        // With one point in the middle the curve is y = x² / 255 + ... halfway between line and point
        let master: &[(u16, u16)] = &[(0, 0), (128, 64), (255, 255)];
        let settings = curves([master, line, line, line]);
        let [r, g, b] = apply(3, &settings, [128; 3]);
        assert!((i32::from(r) - 96).abs() <= 2, "{r}");
        assert_eq!((g, b), (r, r));
        assert_eq!(apply(3, &settings, [0, 255, 0]), [0, 255, 0]);
        // Red has its own curve
        let red: &[(u16, u16)] = &[(0, 64), (255, 255)];
        assert_eq!(apply(3, &curves([line, red, line, line]), [0; 3]), [64, 0, 0]);
        // A vertical step stays a step, also with two points and in the wrong order
        let step: &[(u16, u16)] = &[(0, 0), (100, 0), (100, 255), (100, 255), (255, 255)];
        let threshold: &[(u16, u16)] = &[(100, 0), (100, 255)];
        let wrong: &[(u16, u16)] = &[(200, 0), (100, 0), (100, 255), (0, 255)];
        for (points, dark, light) in [(step, 10, 250), (threshold, 100, 101), (wrong, 199, 201)] {
            let settings = curves([points, line, line, line]);
            near(apply(3, &settings, [dark; 3]), [0; 3], 1);
            near(apply(3, &settings, [light; 3]), [255; 3], 1);
        }
        // A single point is no curve, none at all is an unchanged one
        assert_eq!(parse_correction(&info(3, &curves([&[(0, 0)], line, line, line]))), None);
        assert_eq!(apply(3, &curves([&[]; 4]), [10, 100, 200]), [10, 100, 200]);
    }

    #[test]
    fn levels_keep_their_gamma_point() {
        let slot = |v: [u16; 5]| v.iter().flat_map(|v| (v * 257).to_be_bytes()).collect::<Vec<u8>>();
        // The middle of 0..255 is 127.5, the nearest stored value counts as unchanged
        let same = slot([0, 127, 255, 0, 255]);
        let master = [slot([20, 80, 220, 10, 240]), same.clone(), same.clone(), same.clone()].concat();
        assert_eq!(parse_correction(&info(2, &master)).unwrap()["type"], "levels");
        assert_eq!(apply(2, &master, [20, 80, 220]), [10, 125, 240]);
        let red = [same.clone(), slot([20, 80, 220, 10, 240]), same.clone(), same.clone()].concat();
        let [r, g, b] = apply(2, &red, [80; 3]);
        assert!((i32::from(r) - 125).abs() <= 2 && (g, b) == (80, 80), "{r} {g} {b}");
        assert_eq!(parse_correction(&info(2, &red)).unwrap()["channel"], "r");
        // Two slots, strong gammas in the shadows and near the white point, a threshold
        let strong = slot([0, 64, 255, 0, 255]);
        let two = [same.clone(), strong.clone(), strong, same.clone()].concat();
        near(apply(2, &two, [4; 3]), [32, 32, 4], 2);
        let bright = [slot([0, 247, 255, 0, 255]), same.clone(), same.clone(), same.clone()].concat();
        near(apply(2, &bright, [240; 3]), [68; 3], 2);
        let threshold = [same.clone(), slot([128, 128, 128, 0, 255]), same.clone(), same].concat();
        assert_eq!(apply(2, &threshold, [100; 3]), [0, 100, 100]);
        assert_eq!(apply(2, &threshold, [150; 3]), [255, 150, 150]);
        // Points between two whole numbers in a narrow range
        let raw: Vec<u8> = [25829u16, 26278, 26728, 0, 65535].iter().flat_map(|v| v.to_be_bytes()).collect();
        let line = slot([0, 127, 255, 0, 255]);
        let narrow = [raw, line.clone(), line.clone(), line].concat();
        near(apply(2, &narrow, [102; 3]), [109; 3], 2);
        // A steep master does not magnify the error of the red curve: 0.5 ^ (1 / 2) is at 64
        let line = slot([0, 127, 255, 0, 255]);
        let steep = [slot([120, 125, 130, 0, 255]), slot([0, 64, 255, 0, 255]), line.clone(), line].concat();
        for v in 56..68u8 {
            let red = (255.0 * (f64::from(v) / 255.0).powf(0.5f64.ln() / (64.0f64 / 255.0).ln())).round();
            let want = (255.0 * ((red - 120.0) / 10.0).clamp(0.0, 1.0)).round() as u8;
            near([apply(2, &steep, [v, 0, 0])[0], 0, 0], [want, 0, 0], 2);
        }
    }

    #[test]
    fn the_other_kinds_are_read() {
        assert_eq!(apply(4, &ints(&[120, 0, 0]), [200, 0, 0]), [0, 200, 0]);
        assert_eq!(apply(4, &ints(&[0, -100, 0]), [255, 0, 0]), [128; 3]);
        near(apply(4, &ints(&[0, 0, -30]), [100, 50, 0]), [70, 35, 0], 1);
        near(apply(4, &ints(&[0, 50, 0]), [128, 96, 64]), [160, 100, 40], 12);
        assert_eq!(apply(6, &[], [0, 100, 255]), [255, 155, 0]);
        assert_eq!(apply(7, &ints(&[2]), [127, 128, 0]), [0, 255, 0]);
        near(apply(7, &ints(&[4]), [63, 64, 255]), [0, 85, 255], 1);
        // Every step stays flat, up to the number of steps a curve can hold
        let steps: HashSet<u8> = (0..=255).map(|v| apply(7, &ints(&[28]), [v; 3])[0]).collect();
        assert_eq!(steps.len(), 28);
        assert_eq!(parse_correction(&info(7, &ints(&[29]))), None);
        assert_eq!(apply(8, &ints(&[128]), [128; 3]), [255; 3]);
        // Three stops, the middle one at half of 32768
        let mut gradient = ints(&[0x6c, 24, 28, 3, 16, 1, 2]);
        for (r, g, b, position) in [
            (0x20202020u32, 0x40404040u32, 0x60606060u32, 0u32),
            (0x80808080, 0xa0a0a0a0, 0x30303030, 0x4000),
            (0xf0f0f0f0, 0xd0d0d0d0, 0xb0b0b0b0, 0x8000),
        ] {
            for v in [r, g, b, u32::MAX, 0, position, 0] {
                gradient.extend(v.to_be_bytes());
            }
        }
        assert_eq!(apply(9, &gradient, [0; 3]), [0x20, 0x40, 0x60]);
        assert_eq!(apply(9, &gradient, [255; 3]), [0xf0, 0xd0, 0xb0]);
        near(apply(9, &gradient, [127; 3]), [0x80, 0xa0, 0x30], 1);
    }

    #[test]
    fn color_balance_follows_clip_studio() {
        let balance = |settings: [i32; 10], v: u8| apply(5, &ints(&settings), [v; 3]);
        assert_eq!(balance([1, 0, 0, 0, 0, 0, 0, 0, 0, 0], 10), [10; 3]);
        near(balance([0, -100, 0, 0, 0, 0, 0, 0, 0, 0], 96), [0, 96, 96], 2);
        near(balance([0, 0, 0, 0, 100, 0, 0, 0, 0, 0], 128), [172, 128, 128], 2);
        near(balance([0, 100, 0, 0, 0, 0, 0, 0, 0, 0], 0), [0; 3], 0);
        near(balance([1, 0, 0, 0, 50, 0, 0, 0, 0, 0], 128), [146, 118, 118], 2);
        near(balance([1, -50, 0, 0, 0, 0, 0, 0, 0, 0], 128), [97, 128, 128], 2);
        near(balance([1, 0, 0, 0, 0, 0, 0, 50, 0, 0], 128), [159, 128, 128], 2);
        near(balance([1, 50, 0, 0, 0, 0, 0, 0, 0, 0], 128), [128, 97, 97], 2);
    }

    #[test]
    fn gradient_maps_mix_like_clip_studio() {
        let ramp = [(0, 0, 0), (255, 0, 0x8000)];
        let middle = |mixing, correction| apply(9, &gradient(mixing, correction, &ramp, &[]), [128; 3])[0];
        near([middle(0, 0), middle(2, 0), middle(3, 0)], [128, 99, 188], 3);
        // Pigments: a third of the way with the highest correction, a fifth without
        assert!(middle(1, 0) < middle(1, 3) && middle(1, 3) < 80);
        // A curve of its own that stays dark for the first half
        let own = [(0, 0x10, 0), (255, 0, 0x8000)];
        let dark = gradient(0, 0, &own, &[0.0, 0.0, 0.5, 0.0, 0.75, 0.0, 1.0, 1.0]);
        assert!(apply(9, &dark, [128; 3])[0] < 5);
        assert_eq!(apply(9, &dark, [255; 3]), [255; 3]);
        // The app has no transparent colors, and a curve must be there and usable
        let mut transparent = gradient(0, 0, &ramp, &[]);
        transparent[28 + 12] = 0;
        assert_eq!(parse_correction(&info(9, &transparent)), None);
        assert_eq!(parse_correction(&info(9, &gradient(0, 0, &own, &[]))), None);
        assert_eq!(parse_correction(&info(9, &gradient(0, 0, &own, &[f64::NAN; 4]))), None);
        assert_eq!(parse_correction(&info(9, &dark[..dark.len() - 8])), None);
    }

    #[test]
    fn settings_that_no_curve_can_follow_are_left_out() {
        let noise: Vec<_> = (0..256u32).map(|i| ((i * 97 % 256) as u8, 0, i * 128)).collect();
        assert_eq!(parse_correction(&info(9, &gradient(1, 0, &noise, &[]))), None);
        // Hard bands of black and white, two stops each
        let bands = |count: u32| -> Vec<_> {
            let edge = |i: u32| i * 0x8000 / count;
            (0..count).flat_map(|i| [i, i + 1].map(|at| ((i % 2 * 255) as u8, 0, edge(at)))).collect()
        };
        assert_eq!(parse_correction(&info(9, &gradient(1, 0, &bands(40), &[]))), None);
        let few = gradient(1, 0, &bands(10), &[]);
        assert_eq!((apply(9, &few, [12; 3]), apply(9, &few, [38; 3])), ([0; 3], [255; 3]));
        // An unknown way of mixing
        assert_eq!(parse_correction(&info(9, &gradient(4, 0, &bands(2), &[]))), None);
        // The settings come back unchanged from the interface, or the file could not be saved
        for mixing in 1..=3 {
            let settings = parse_correction(&info(9, &gradient(mixing, 0, &bands(9), &[]))).unwrap();
            assert_eq!(serde_json::from_str::<Value>(&settings.to_string()).unwrap(), settings);
        }
        // Darkening with a shift of hue or saturation
        for settings in [[1, 0, -50], [0, 20, -1]] {
            assert_eq!(parse_correction(&info(4, &ints(&settings))), None);
        }
    }

    #[test]
    fn damaged_settings_are_refused() {
        assert_eq!(parse_correction(&[]), None);
        assert_eq!(parse_correction(&[1]), None);
        for kind in [0, 1, 2, 3, 4, 5, 7, 8, 9, 10, u32::MAX] {
            for size in [0, 3] {
                assert_eq!(parse_correction(&info(kind, &vec![0xff; size])), None, "{kind} {size}");
            }
        }
        // Counts and sizes far beyond the data
        assert_eq!(parse_correction(&info(3, &[0xff; 520])), None);
        assert_eq!(parse_correction(&info(9, &[0xff; 64])), None);
        assert_eq!(parse_correction(&info(9, &ints(&[0, i32::MAX, 28, 2]))), None);
        assert_eq!(parse_correction(&info(9, &ints(&[0, 24, 28, 200]))), None);
        assert_eq!(parse_correction(&info(7, &ints(&[i32::MAX]))), None);
        // Extreme values stay usable
        for (kind, value) in [1, 5, 8].map(|kind| (kind, i32::MIN)).into_iter().chain([1, 4, 5, 8].map(|kind| (kind, i32::MAX))) {
            apply(kind, &ints(&[value; 10]), [10, 128, 240]);
        }
        apply(4, &ints(&[0, 0, i32::MIN]), [10, 128, 240]);
    }
}
