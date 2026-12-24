//! Clip Studio Paint style 1-bit rational-lattice screentone halftone WGSL evaluator.
//!
//! Ported 1:1 from `src/utils/compositor/shaders/screentoneGlsl.ts` with Euclidean `glsl_mod`
//! (critical because WGSL `%` is truncated remainder and returns negative values for negative `x`)
//! and explicit precomputed derivatives (`d_doc_x`, `d_doc_y`) so calls stay in uniform control flow.
//!
//! Besides the four closed-form spot functions (circle / euclidean / line / lozenge), tones can be
//! driven by rank-equalized threshold maps (see `compositor::tone_maps`):
//! - mode 1: dot-shape cell map (all CSP dot types: star, heart, flower, …) on the halftone lattice
//! - mode 2: document-space texture map (noise / paper / user texture tones)
//! - mode 3: cell map roughened by a texture, re-uniformized so density stays exact
//!
//! `tone_ext = [offset_x, offset_y, texel_px, texture_mix]`,
//! `tone_ext_flags = [mode, invert_texture, reflect_opacity, white_between_dots]`.
//! The CPU reference is `tone_maps::ToneEvaluator`.

pub const SCREENTONE_WGSL: &str = r#"
fn glsl_mod(x: f32, y: f32) -> f32 {
    return x - y * floor(x / y);
}

fn tone_load_raw(map: texture_2d<f32>, c: vec2<i32>, size: vec2<i32>) -> f32 {
    let w = ((c % size) + size) % size;
    return textureLoad(map, w, 0).r * 255.0;
}

// Periodic bilinear sample of an equalized threshold map at texel-space `t`; returns the
// uniform threshold in (0, 1).
fn tone_sample_map(map: texture_2d<f32>, t: vec2<f32>) -> f32 {
    let size = max(vec2<i32>(textureDimensions(map, 0)), vec2<i32>(1));
    let p = t - vec2<f32>(0.5);
    let p0 = floor(p);
    let f = p - p0;
    let i0 = vec2<i32>(p0);
    let a = tone_load_raw(map, i0, size);
    let b = tone_load_raw(map, i0 + vec2<i32>(1, 0), size);
    let c = tone_load_raw(map, i0 + vec2<i32>(0, 1), size);
    let d = tone_load_raw(map, i0 + vec2<i32>(1, 1), size);
    return (mix(mix(a, b, f.x), mix(c, d, f.x), f.y) + 0.5) / 256.0;
}

// CDF of a*U1 + b*U2 (a + b = 1): maps a mix of two uniform thresholds back to uniform.
fn tone_sum_uniform_cdf(x: f32, a: f32, b: f32) -> f32 {
    let lo = min(a, b);
    let hi = max(max(a, b), 0.0001);
    if (lo < 0.0001) {
        return clamp(x / hi, 0.0, 1.0);
    }
    if (x <= 0.0) {
        return 0.0;
    }
    if (x >= 1.0) {
        return 1.0;
    }
    let two_ab = 2.0 * a * b;
    if (x < lo) {
        return x * x / two_ab;
    }
    if (x < hi) {
        return (x - lo * 0.5) / hi;
    }
    let y = 1.0 - x;
    return 1.0 - y * y / two_ab;
}

// Every density is a pair, so two of them share the work of one dot.
fn eval_screentone_ink_at_pixel(
    doc_px: vec2<f32>,
    density: vec2<f32>,
    a: f32,
    b: f32,
    denom: f32,
    dot_shape: u32,
) -> vec2<f32> {
    let xr = doc_px.x * a - doc_px.y * b;
    let yr = doc_px.x * b + doc_px.y * a;
    let u = (glsl_mod(xr, denom) / denom) - 0.5;
    let v = (glsl_mod(yr, denom) / denom) - 0.5;
    let none = vec2<f32>(0.0);
    let full = vec2<f32>(1.0);

    if (dot_shape == 2u) {
        // Line (parallel manga hatching)
        return select(none, full, vec2<f32>(1.0 - 2.0 * abs(u)) >= (full - density));
    } else if (dot_shape == 3u) {
        // Diamond / lozenge (area-calibrated)
        let light = full - sqrt(0.5 * density);
        let dark = sqrt(0.5 * (full - density));
        let d_thresh = select(dark, light, density <= vec2<f32>(0.5));
        return select(none, full, vec2<f32>(1.0 - (abs(u) + abs(v))) >= d_thresh);
    } else if (dot_shape == 1u) {
        // Smooth continuous Euclidean dot (area-calibrated cosine spot)
        let spot = 0.5 + 0.25 * (cos(6.2831853 * u) + cos(6.2831853 * v));
        let is_light = density <= vec2<f32>(0.5);
        let eu = select(2.0 * (full - density), 2.0 * density, is_light);
        let e_off = 0.78539816 * eu - 0.28539816 * eu * eu;
        let e_thresh = select(e_off, full - e_off, is_light);
        return select(none, full, vec2<f32>(spot) >= e_thresh);
    } else {
        // Clip Studio Paint standard Circle dot (exact geometric round dot)
        let light = sqrt(density * 0.31830989);
        let dark = vec2<f32>(0.70710678) - 0.20710678 * pow(max(none, (full - density) / 0.21460184), vec2<f32>(0.43));
        let r_dot = select(dark, light, density <= vec2<f32>(0.78539816));
        return select(none, full, vec2<f32>(u * u + v * v) <= (r_dot * r_dot + vec2<f32>(0.000001)));
    }
}

// Full tone evaluation (analytic spot functions or equalized threshold maps).
fn eval_tone_ink(
    doc_px_in: vec2<f32>,
    density: vec2<f32>,
    a: f32,
    b: f32,
    denom: f32,
    dot_shape: u32,
    angle_rad: f32,
    ext: vec4<f32>,
    ext_flags: vec4<u32>,
    cell_map: texture_2d<f32>,
    tex_map: texture_2d<f32>,
) -> vec2<f32> {
    let doc_px = doc_px_in + floor(ext.xy);
    let mode = ext_flags.x;
    if (mode == 0u) {
        return eval_screentone_ink_at_pixel(doc_px, density, a, b, denom, dot_shape);
    }

    var t_tex = 0.5;
    if (mode >= 2u) {
        let c = doc_px + vec2<f32>(0.5);
        let cs = cos(angle_rad);
        let sn = sin(angle_rad);
        let rt = vec2<f32>(c.x * cs + c.y * sn, -c.x * sn + c.y * cs) / max(0.05, ext.z);
        t_tex = tone_sample_map(tex_map, rt);
        if (ext_flags.y != 0u) {
            t_tex = 1.0 - t_tex;
        }
        if (mode == 2u) {
            return select(vec2<f32>(0.0), vec2<f32>(1.0), vec2<f32>(t_tex) < density);
        }
    }

    let xr = doc_px.x * a - doc_px.y * b;
    let yr = doc_px.x * b + doc_px.y * a;
    let u = (glsl_mod(xr, denom) / denom) - 0.5;
    let v = (glsl_mod(yr, denom) / denom) - 0.5;
    let csize = vec2<f32>(textureDimensions(cell_map, 0));
    var t = tone_sample_map(cell_map, (vec2<f32>(u, v) + vec2<f32>(0.5)) * csize);
    if (mode == 3u) {
        let wb = clamp(ext.w, 0.0, 1.0);
        let wa = 1.0 - wb;
        t = tone_sum_uniform_cdf(wa * t + wb * t_tex, wa, wb);
    }
    return select(vec2<f32>(0.0), vec2<f32>(1.0), vec2<f32>(t) < density);
}

// Share of a pixel the dots cover at each `density`.
fn tone_coverage(
    density: vec2<f32>,
    doc_coord: vec2<f32>,
    d_doc_x: vec2<f32>,
    d_doc_y: vec2<f32>,
    tone_frequency: f32,
    tone_angle_rad: f32,
    tone_dpi: f32,
    tone_dot_shape: u32,
    zoom: f32,
    ext: vec4<f32>,
    ext_flags: vec4<u32>,
    cell_map: texture_2d<f32>,
    tex_map: texture_2d<f32>,
) -> vec2<f32> {
    let solid = step(vec2<f32>(0.999), density);
    let is_flat = abs(density - vec2<f32>(0.5)) >= vec2<f32>(0.499);
    if (all(is_flat)) {
        return solid;
    }

    let cell_size = max(3.5, tone_dpi / max(1.0, tone_frequency));
    let cos_a = cos(tone_angle_rad);
    let sin_a = sin(tone_angle_rad);

    var a = floor(cell_size * cos_a + 0.5);
    var b = floor(cell_size * sin_a + 0.5);
    var denom = a * a + b * b;
    if (denom < 4.0) {
        let fb = max(2.0, floor(cell_size + 0.5));
        if (abs(cos_a) >= abs(sin_a)) {
            if (cos_a >= 0.0) { a = fb; } else { a = -fb; }
            b = 0.0;
        } else {
            a = 0.0;
            if (sin_a >= 0.0) { b = fb; } else { b = -fb; }
        }
        denom = a * a + b * b;
    }

    // At 100%+ zoom (and 1:1 GPU export), emit strictly 1-bit binary CSP pixels
    if (zoom >= 0.99) {
        let ink = eval_tone_ink(floor(doc_coord), density, a, b, denom, tone_dot_shape, tone_angle_rad, ext, ext_flags, cell_map, tex_map);
        return select(ink, solid, is_flat);
    }

    // Below 100% zoom: anti-moiré 2x2 supersampling converging smoothly to continuous density
    var cell_px = sqrt(denom);
    if (ext_flags.x == 2u) {
        // Texture / noise tones: grain size is a few texels.
        cell_px = max(1.5, ext.z * 2.5);
    }
    let footprint = max(length(d_doc_x), length(d_doc_y));
    let moire_blend = 1.0 - smoothstep(cell_px * 0.35, cell_px * 0.85, footprint);
    if (moire_blend <= 0.001) {
        return select(density, solid, is_flat);
    }

    let s0 = eval_tone_ink(floor(doc_coord - 0.25 * d_doc_x - 0.25 * d_doc_y), density, a, b, denom, tone_dot_shape, tone_angle_rad, ext, ext_flags, cell_map, tex_map);
    let s1 = eval_tone_ink(floor(doc_coord + 0.25 * d_doc_x - 0.25 * d_doc_y), density, a, b, denom, tone_dot_shape, tone_angle_rad, ext, ext_flags, cell_map, tex_map);
    let s2 = eval_tone_ink(floor(doc_coord - 0.25 * d_doc_x + 0.25 * d_doc_y), density, a, b, denom, tone_dot_shape, tone_angle_rad, ext, ext_flags, cell_map, tex_map);
    let s3 = eval_tone_ink(floor(doc_coord + 0.25 * d_doc_x + 0.25 * d_doc_y), density, a, b, denom, tone_dot_shape, tone_angle_rad, ext, ext_flags, cell_map, tex_map);
    let ss_cov = 0.25 * (s0 + s1 + s2 + s3);

    return select(mix(density, ss_cov, moire_blend), solid, is_flat);
}

fn evaluate_screentone(
    src_color: vec4<f32>,
    doc_coord: vec2<f32>,
    d_doc_x: vec2<f32>,
    d_doc_y: vec2<f32>,
    tone_frequency: f32,
    tone_angle_rad: f32,
    tone_dpi: f32,
    tone_dot_shape: u32,
    tone_density: f32,
    tone_density_type: u32,
    zoom: f32,
    ext: vec4<f32>,
    ext_flags: vec4<u32>,
    cell_map: texture_2d<f32>,
    tex_map: texture_2d<f32>,
) -> vec4<f32> {
    if (src_color.a < 0.0039) {
        return vec4<f32>(0.0);
    }

    var density: f32;
    if (tone_density_type == 0u) {
        // Specified density (dedicated CSP tone layer)
        density = clamp(tone_density * src_color.a, 0.0, 1.0);
    } else {
        // Image brightness luminance mode
        let lum = dot(src_color.rgb, vec3<f32>(0.299, 0.587, 0.114));
        density = clamp((1.0 - lum) * src_color.a, 0.0, 1.0);
    }

    // White between the dots, where the opacity of the layer covers its place in the pattern
    let has_white = ext_flags.w != 0u && tone_density_type != 0u;
    let densities = vec2<f32>(density, select(density, clamp(src_color.a, 0.0, 1.0), has_white));
    let coverage = tone_coverage(densities, doc_coord, d_doc_x, d_doc_y, tone_frequency, tone_angle_rad, tone_dpi, tone_dot_shape, zoom, ext, ext_flags, cell_map, tex_map);
    let ink = coverage.x;
    if (!has_white) {
        return vec4<f32>(0.0, 0.0, 0.0, ink);
    }
    let alpha = max(coverage.y, ink);
    if (alpha <= 0.0) {
        return vec4<f32>(0.0);
    }
    return vec4<f32>(vec3<f32>(1.0 - ink / alpha), alpha);
}
"#;
