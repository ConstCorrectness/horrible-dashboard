//! Crossfire-Grade Procedural PBR Textures & Surfaces Engine for HorribleAssault.
//!
//! Generates high-fidelity, deterministic procedural PBR surface textures and materials
//! matching `packages/core/src/modules/hassault/textures3d.ts`.
//!
//! Provides 18 distinct surface materials packed into a 2D Texture Array on the GPU
//! (the six after the site decals — masonry, plaster, cobblestone, roof tile,
//! carpet, brick — exist for the GLB maps' materials; see `glb-surfaces.json`):
//! 1. Asphalt Road with road stripes and aggregate gravel.
//! 2. Polished Bank Marble Floor with elegant veining and grout lines.
//! 3. Weathered Architectural Concrete with formwork seams and tie-rod holes.
//! 4. Brushed Vault Steel with perimeter rivets and anisotropic brush grain.
//! 5. 45-Degree Industrial Hazard Warning Stripes.
//! 6. Rich Dark Mahogany Wood Planks for teller counters.
//! 7. Military Tactical Crates with metal corner reinforcements.
//! 8. Corrugated Industrial Metal for shipping containers (Junk Flea).
//! 9. Bulletproof Bank Glass (semi-transparent, specular reflection).
//! 10. Polished Gold Bullion for vault pallets.
//! 11. Tactical Bomb Site Spray Stencils ("A").
//! 12. Tactical Bomb Site Spray Stencils ("B").

pub const TEXTURE_SIZE: u32 = 256;
/// The generated surfaces, then the photographed ones' albedo, then their detail.
pub const GENERATED_LAYERS: u32 = 18;
/// Surfaces backed by photographed CC0 maps (`apps/web/public/maps/textures/`).
pub const PHOTO_COUNT: u32 = 25;
/// Base layer index for the 18 procedural normal + micro-roughness detail layers.
pub const GENERATED_DETAIL_BASE: u32 = GENERATED_LAYERS + PHOTO_COUNT * 2;
/// Every layer of the array: 18 generated albedos, 25 photo albedos, 25 photo
/// details, and 18 generated normal+roughness detail layers. The generated
/// albedos never move; `shader.wgsl` hardcodes the photo range, the photo detail
/// offset and the generated detail base, so a new photo kind changes those three.
pub const LAYER_COUNT: u32 = GENERATED_LAYERS * 2 + PHOTO_COUNT * 2;

/// Fast deterministic pseudo-random hash.
fn hash(x: f32, y: f32, seed: f32) -> f32 {
    let n = (x * 127.1 + y * 311.7 + seed * 157.3).sin() * 43758.5453123;
    n - n.floor()
}

/// 2D Smooth Value Noise.
fn noise2d(x: f32, y: f32, period: f32) -> f32 {
    let xi = x.floor();
    let yi = y.floor();
    let xf = x - xi;
    let yf = y - yi;
    let u = xf * xf * (3.0 - 2.0 * xf);
    let v = yf * yf * (3.0 - 2.0 * yf);
    let w = |n: f32| ((n % period) + period) % period;

    let a = hash(w(xi), w(yi), 0.0);
    let b = hash(w(xi + 1.0), w(yi), 0.0);
    let c = hash(w(xi), w(yi + 1.0), 0.0);
    let d = hash(w(xi + 1.0), w(yi + 1.0), 0.0);

    a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v
}

/// Fractal Brownian Motion (fBm) multi-octave noise.
fn fbm(x: f32, y: f32, octaves: usize) -> f32 {
    let mut val = 0.0;
    let mut amp = 0.5;
    let mut freq = 1.0;
    let mut max = 0.0;
    for _ in 0..octaves {
        val += noise2d(x * freq, y * freq, 256.0 * freq) * amp;
        max += amp;
        amp *= 0.5;
        freq *= 2.0;
    }
    val / max
}

/// 1. Tactical Asphalt Road:
/// High-frequency aggregate gravel, bitumen tonal variation, and yellow/white road marking stripes.
pub fn draw_asphalt_tile(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0u8; (width * height * 4) as usize];
    for y in 0..height {
        for x in 0..width {
            let u = x as f32 / width as f32;
            let v = y as f32 / height as f32;
            let n_gravel = fbm(u * 64.0, v * 64.0, 4);
            let n_macro = fbm(u * 6.0, v * 6.0, 3);
            let base_gray = (45.0 + n_macro * 25.0 + (n_gravel - 0.5) * 35.0).floor();

            let mut r = base_gray;
            let mut g = base_gray;
            let mut b = base_gray + 2.0;

            // Road markings: center yellow dashed stripe (u in 0.47..0.53, dashed in v)
            if (0.47..=0.53).contains(&u) && (0.15..=0.85).contains(&v) {
                let edge = (u - 0.47).abs().min((0.53 - u).abs()) / 0.03;
                let wear = 0.75 + 0.25 * n_gravel;
                r = (r * (1.0 - edge) + (220.0 * wear) * edge).floor();
                g = (g * (1.0 - edge) + (180.0 * wear) * edge).floor();
                b = (b * (1.0 - edge) + (25.0 * wear) * edge).floor();
            }

            // Edge white border stripes (u near 0.04..0.08 or 0.92..0.96)
            if (0.04..=0.08).contains(&u) || (0.92..=0.96).contains(&u) {
                let wear = 0.70 + 0.30 * n_gravel;
                r = r.max(190.0 * wear).floor();
                g = g.max(190.0 * wear).floor();
                b = b.max(195.0 * wear).floor();
            }

            let idx = ((y * width + x) * 4) as usize;
            out[idx] = r.clamp(0.0, 255.0) as u8;
            out[idx + 1] = g.clamp(0.0, 255.0) as u8;
            out[idx + 2] = b.clamp(0.0, 255.0) as u8;
            out[idx + 3] = 255;
        }
    }
    out
}

/// 2. Bank Grand Lobby Polished Marble Floor:
/// Quad tile grid with clean grout joints, organic veining, and high gloss finish.
pub fn draw_marble_tile(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0u8; (width * height * 4) as usize];
    let tiles = 2.0; // 2x2 tile grid per texture
    for y in 0..height {
        for x in 0..width {
            let u = x as f32 / width as f32;
            let v = y as f32 / height as f32;

            // Grout line calculation
            let tu = (u * tiles) % 1.0;
            let tv = (v * tiles) % 1.0;
            let dist_grout = tu.min(1.0 - tu).min(tv.min(1.0 - tv));
            let is_grout = dist_grout < 0.025;
            let grout_factor = (dist_grout / 0.025).min(1.0);

            // Organic marble veining using turbulence noise
            let turb = fbm(u * 8.0, v * 8.0, 4) * 4.0;
            let vein = (u * 12.0 + v * 12.0 + turb).sin();
            let vein_dark = vein.abs().powi(4) * 0.35;

            // Base marble color: luxurious ivory-white with subtle warm gray tint
            let mut r = 230.0 - vein_dark * 120.0;
            let mut g = 226.0 - vein_dark * 115.0;
            let mut b = 220.0 - vein_dark * 105.0;

            // Alternate checkerboard warmth
            let tile_x = (u * tiles).floor() as i32;
            let tile_y = (v * tiles).floor() as i32;
            if (tile_x + tile_y) % 2 == 1 {
                r *= 0.94;
                g *= 0.94;
                b *= 0.95;
            }

            // Dark grout lines
            if is_grout {
                let dark_grout = 75.0;
                r = r * grout_factor + dark_grout * (1.0 - grout_factor);
                g = g * grout_factor + dark_grout * (1.0 - grout_factor);
                b = b * grout_factor + dark_grout * (1.0 - grout_factor);
            }

            let idx = ((y * width + x) * 4) as usize;
            out[idx] = r.clamp(0.0, 255.0) as u8;
            out[idx + 1] = g.clamp(0.0, 255.0) as u8;
            out[idx + 2] = b.clamp(0.0, 255.0) as u8;
            out[idx + 3] = 255;
        }
    }
    out
}

/// 3. Weathered Architectural Concrete Panels:
/// Structural modular concrete panels with formwork seams, tie-rod holes, and aggregate grit.
pub fn draw_concrete_tile(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0u8; (width * height * 4) as usize];
    for y in 0..height {
        for x in 0..width {
            let u = x as f32 / width as f32;
            let v = y as f32 / height as f32;

            // Panel seam lines: 2 panels horizontally and vertically
            let pu = (u * 2.0) % 1.0;
            let pv = (v * 2.0) % 1.0;
            let edge_u = pu.min(1.0 - pu);
            let edge_v = pv.min(1.0 - pv);
            let is_seam = edge_u.min(edge_v) < 0.018;

            // Tie-rod indentations in panel corners
            let hole_u = (pu - 0.12).abs() < 0.03 || (pu - 0.88).abs() < 0.03;
            let hole_v = (pv - 0.12).abs() < 0.03 || (pv - 0.88).abs() < 0.03;
            let is_hole = hole_u && hole_v;

            // Aggregate texture
            let n_fine = fbm(u * 32.0, v * 32.0, 4);
            let n_macro = fbm(u * 4.0, v * 4.0, 3);
            let mut val = 145.0 + (n_macro - 0.5) * 30.0 + (n_fine - 0.5) * 20.0;

            // Vertical rain/grime streak
            let streak = noise2d(u * 16.0, 0.5, 256.0) * (1.0 - v) * 25.0;
            val -= streak;

            if is_seam {
                val *= 0.55;
            }
            if is_hole {
                val *= 0.35;
            }

            let idx = ((y * width + x) * 4) as usize;
            out[idx] = (val * 0.98).clamp(0.0, 255.0) as u8;
            out[idx + 1] = (val * 1.00).clamp(0.0, 255.0) as u8;
            out[idx + 2] = (val * 1.02).clamp(0.0, 255.0) as u8;
            out[idx + 3] = 255;
        }
    }
    out
}

/// 4. Brushed Vault Steel Blast Door:
/// Directional anisotropic brushed finish, beveled border, and steel rivet studs.
pub fn draw_vault_steel_tile(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0u8; (width * height * 4) as usize];
    for y in 0..height {
        for x in 0..width {
            let u = x as f32 / width as f32;
            let v = y as f32 / height as f32;

            // Horizontal brushed metal grain
            let grain = noise2d(u * 2.0, v * 128.0, 256.0) * 28.0;
            let mut val = 120.0 + grain;

            // Perimeter bevel border
            let edge = u.min(1.0 - u).min(v.min(1.0 - v));
            if edge < 0.06 {
                val *= 0.6 + (edge / 0.06) * 0.4;
            }

            // Perimeter round steel rivets
            let rivet_spacing = 0.125;
            let on_rivet_line = (edge - 0.04).abs() < 0.015;
            let rivet_x = ((u % rivet_spacing) - rivet_spacing / 2.0).abs() < 0.015;
            let rivet_y = ((v % rivet_spacing) - rivet_spacing / 2.0).abs() < 0.015;
            if on_rivet_line && (rivet_x || rivet_y) {
                val = (val + 65.0).min(255.0); // Bright specular rivet cap
            }

            let idx = ((y * width + x) * 4) as usize;
            out[idx] = (val * 0.95).clamp(0.0, 255.0) as u8;
            out[idx + 1] = (val * 1.00).clamp(0.0, 255.0) as u8;
            out[idx + 2] = (val * 1.08).clamp(0.0, 255.0) as u8;
            out[idx + 3] = 255;
        }
    }
    out
}

/// 5. Industrial Hazard Warning Stripes:
/// 45-degree bold diagonal yellow/black safety stripes used on vault frames & dangerous areas.
pub fn draw_hazard_tile(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0u8; (width * height * 4) as usize];
    for y in 0..height {
        for x in 0..width {
            let u = x as f32 / width as f32;
            let v = y as f32 / height as f32;

            // 45 degree repeating diagonal bands
            let stripe = ((u + v) * 8.0) % 1.0;
            let is_yellow = stripe < 0.5;

            let n_grit = (noise2d(u * 32.0, v * 32.0, 256.0) - 0.5) * 25.0;

            let (r, g, b) = if is_yellow {
                (245.0 + n_grit, 185.0 + n_grit, 20.0 + n_grit)
            } else {
                (35.0 + n_grit, 35.0 + n_grit, 38.0 + n_grit)
            };

            let idx = ((y * width + x) * 4) as usize;
            out[idx] = r.clamp(0.0, 255.0) as u8;
            out[idx + 1] = g.clamp(0.0, 255.0) as u8;
            out[idx + 2] = b.clamp(0.0, 255.0) as u8;
            out[idx + 3] = 255;
        }
    }
    out
}

/// 6. Mahogany Wood Planks:
/// Rich polished dark mahogany wood with directional organic grain for teller counters.
pub fn draw_wood_tile(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0u8; (width * height * 4) as usize];
    let planks = 4.0;
    for y in 0..height {
        for x in 0..width {
            let u = x as f32 / width as f32;
            let v = y as f32 / height as f32;

            // Plank seams
            let pv = (v * planks) % 1.0;
            let is_seam = pv.min(1.0 - pv) < 0.02;

            // Wood grain along X
            let grain = (u * 2.0 + noise2d(u * 4.0, v * 32.0, 256.0) * 8.0).sin();
            let intensity = 0.8 + 0.2 * grain;

            let mut r = 135.0 * intensity;
            let mut g = 65.0 * intensity;
            let mut b = 32.0 * intensity;

            if is_seam {
                r *= 0.4;
                g *= 0.4;
                b *= 0.4;
            }

            let idx = ((y * width + x) * 4) as usize;
            out[idx] = r.clamp(0.0, 255.0) as u8;
            out[idx + 1] = g.clamp(0.0, 255.0) as u8;
            out[idx + 2] = b.clamp(0.0, 255.0) as u8;
            out[idx + 3] = 255;
        }
    }
    out
}

/// 7. Military Tactical Supply Crate:
/// Olive-drab crate with steel corner angle brackets, rivets, and stenciled markings.
pub fn draw_tactical_crate_tile(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0u8; (width * height * 4) as usize];
    for y in 0..height {
        for x in 0..width {
            let u = x as f32 / width as f32;
            let v = y as f32 / height as f32;

            let edge = u.min(1.0 - u).min(v.min(1.0 - v));
            let is_steel_frame = edge < 0.12;

            let n_wood = fbm(u * 8.0, v * 8.0, 3);
            let mut r = 85.0 + (n_wood - 0.5) * 20.0;
            let mut g = 95.0 + (n_wood - 0.5) * 20.0;
            let mut b = 65.0 + (n_wood - 0.5) * 15.0;

            if is_steel_frame {
                r = 55.0;
                g = 58.0;
                b = 62.0;
                if (edge - 0.06).abs() < 0.02 && (u < 0.2 || u > 0.8 || v < 0.2 || v > 0.8) {
                    r += 40.0;
                    g += 40.0;
                    b += 45.0;
                }
            }

            // Diagonal cross-brace in center
            let diag1 = (u - v).abs();
            let diag2 = (u - (1.0 - v)).abs();
            if (diag1 < 0.035 || diag2 < 0.035) && !is_steel_frame {
                r *= 0.85;
                g *= 0.85;
                b *= 0.85;
            }

            let idx = ((y * width + x) * 4) as usize;
            out[idx] = r.clamp(0.0, 255.0) as u8;
            out[idx + 1] = g.clamp(0.0, 255.0) as u8;
            out[idx + 2] = b.clamp(0.0, 255.0) as u8;
            out[idx + 3] = 255;
        }
    }
    out
}

/// 8. Corrugated Metal Container (Junk Flea):
/// Industrial shipping container with horizontal ribbed corrugation and weathered paint.
pub fn draw_container_tile(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0u8; (width * height * 4) as usize];
    for y in 0..height {
        for x in 0..width {
            let u = x as f32 / width as f32;
            let v = y as f32 / height as f32;

            let rib = (v * std::f32::consts::PI * 16.0).sin();
            let shade = 0.75 + 0.25 * rib;

            let n_rust = fbm(u * 12.0, v * 12.0, 3);
            let mut r = 40.0 * shade;
            let mut g = 75.0 * shade;
            let mut b = 120.0 * shade;

            if n_rust > 0.65 {
                let rust_f = (n_rust - 0.65) / 0.35;
                r = r * (1.0 - rust_f) + 140.0 * rust_f;
                g = g * (1.0 - rust_f) + 65.0 * rust_f;
                b = b * (1.0 - rust_f) + 35.0 * rust_f;
            }

            let idx = ((y * width + x) * 4) as usize;
            out[idx] = r.clamp(0.0, 255.0) as u8;
            out[idx + 1] = g.clamp(0.0, 255.0) as u8;
            out[idx + 2] = b.clamp(0.0, 255.0) as u8;
            out[idx + 3] = 255;
        }
    }
    out
}

/// 9. Bulletproof Bank Glass:
/// Translucent tinted glass surface with delicate edge refraction sheen.
pub fn draw_glass_tile(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0u8; (width * height * 4) as usize];
    for y in 0..height {
        for x in 0..width {
            let u = x as f32 / width as f32;
            let v = y as f32 / height as f32;
            let sheen = (u * 6.0 + v * 4.0).sin() * 15.0;
            let r = 196.0 + sheen;
            let g = 226.0 + sheen;
            let b = 248.0 + sheen;
            let idx = ((y * width + x) * 4) as usize;
            out[idx] = r.clamp(0.0, 255.0) as u8;
            out[idx + 1] = g.clamp(0.0, 255.0) as u8;
            out[idx + 2] = b.clamp(0.0, 255.0) as u8;
            out[idx + 3] = 160;
        }
    }
    out
}

/// 10. Polished Gold Bullion:
/// Brushed metallic reflective gold bullion surface.
pub fn draw_gold_tile(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0u8; (width * height * 4) as usize];
    for y in 0..height {
        for x in 0..width {
            let u = x as f32 / width as f32;
            let v = y as f32 / height as f32;
            let grain = noise2d(u * 64.0, v * 2.0, 256.0) * 20.0;
            let r: f32 = 255.0;
            let g = 215.0 + grain;
            let b = grain.max(0.0);
            let idx = ((y * width + x) * 4) as usize;
            out[idx] = r.clamp(0.0, 255.0) as u8;
            out[idx + 1] = g.clamp(0.0, 255.0) as u8;
            out[idx + 2] = b.clamp(0.0, 255.0) as u8;
            out[idx + 3] = 255;
        }
    }
    out
}

/// 11 & 12. Tactical Bomb Site Spray Decal ("A" or "B"):
/// Bold red/white stenciled military target tag for walls/floors.
pub fn draw_site_decal_tile(site: char, width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0u8; (width * height * 4) as usize];
    let cx = width as f32 / 2.0;
    let cy = height as f32 / 2.0;
    let r_outer = width as f32 * 0.42;
    let r_inner = width as f32 * 0.34;

    for y in 0..height {
        for x in 0..width {
            let dx = x as f32 - cx;
            let dy = y as f32 - cy;
            let dist = (dx * dx + dy * dy).sqrt();

            let is_ring = dist <= r_outer && dist >= r_inner;

            let nx = (x as f32 - (cx - width as f32 * 0.25)) / (width as f32 * 0.5);
            let ny = (y as f32 - (cy - height as f32 * 0.25)) / (height as f32 * 0.5);
            let mut is_letter = false;

            if (0.0..=1.0).contains(&nx) && (0.0..=1.0).contains(&ny) {
                if site == 'A' {
                    let in_leg1 = (ny - (1.0 - nx * 1.6)).abs() < 0.12 && nx <= 0.5;
                    let in_leg2 = (ny - (1.0 - (1.0 - nx) * 1.6)).abs() < 0.12 && nx >= 0.5;
                    let in_cross = (ny - 0.55).abs() < 0.08 && nx >= 0.25 && nx <= 0.75;
                    is_letter = in_leg1 || in_leg2 || in_cross;
                } else {
                    let in_stem = nx <= 0.25;
                    let in_top_loop =
                        (((nx - 0.4).powi(2) + (ny - 0.3).powi(2)).sqrt() - 0.25).abs() < 0.09
                            && nx >= 0.25;
                    let in_bot_loop =
                        (((nx - 0.45).powi(2) + (ny - 0.7).powi(2)).sqrt() - 0.28).abs() < 0.09
                            && nx >= 0.25;
                    is_letter = in_stem || in_top_loop || in_bot_loop;
                }
            }

            let idx = ((y * width + x) * 4) as usize;
            if is_ring || is_letter {
                let spray = 0.85 + 0.15 * hash(x as f32, y as f32, 0.0);
                out[idx] = (225.0 * spray).floor() as u8;
                out[idx + 1] = (35.0 * spray).floor() as u8;
                out[idx + 2] = (30.0 * spray).floor() as u8;
                out[idx + 3] = 255;
            } else {
                out[idx] = 0;
                out[idx + 1] = 0;
                out[idx + 2] = 0;
                out[idx + 3] = 0;
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// GLB map surfaces — a port of the "GLB map surfaces" block in
// `packages/core/src/modules/hassault/textures3d.ts`.
//
// The modelled maps carry an authored base colour per material and nothing
// else, so the tiles are *detail*: `normalize_detail_tile` turns each into grey
// luminance with a linear mean of `detailMean`, the shader multiplies it by the
// vertex colour times 1.5 (`detailGain`), and a surface averages out to the
// colour the mapper chose.
// ---------------------------------------------------------------------------

/// fBm that tiles: every octave's lattice period divides the tile exactly.
fn fbm_tiled(u: f32, v: f32, cells: f32, octaves: usize) -> f32 {
    let mut val = 0.0;
    let mut amp = 0.5;
    let mut freq = cells;
    let mut max = 0.0;
    for _ in 0..octaves {
        val += noise2d(u * freq, v * freq, freq) * amp;
        max += amp;
        amp *= 0.5;
        freq *= 2.0;
    }
    val / max
}

fn wrap(n: f32, period: f32) -> f32 {
    ((n % period) + period) % period
}

fn write_grey(out: &mut [u8], idx: usize, val: f32) {
    let g = val.floor().clamp(0.0, 255.0) as u8;
    out[idx] = g;
    out[idx + 1] = g;
    out[idx + 2] = g;
    out[idx + 3] = 255;
}

/// Coursed ashlar: four courses of two blocks in running bond, per-block tone,
/// recessed mortar and worn arrises. Sandstone, limestone, paving, curbs.
pub fn draw_masonry_tile(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0u8; (width * height * 4) as usize];
    let (rows, cols, mortar) = (4.0f32, 2.0f32, 0.012f32);
    for y in 0..height {
        for x in 0..width {
            let u = x as f32 / width as f32;
            let v = y as f32 / height as f32;
            let row = (v * rows).floor();
            let fv = v * rows - row;
            let cu = u * cols + (row % 2.0) * 0.5;
            let col = cu.floor();
            let fu = cu - col;
            let d = (fu.min(1.0 - fu) / cols).min(fv.min(1.0 - fv) / rows);
            let grain =
                (fbm_tiled(u, v, 32.0, 3) - 0.5) * 22.0 + (fbm_tiled(u, v, 4.0, 3) - 0.5) * 16.0;
            let mut val = 205.0 + (hash(wrap(col, cols), row, 3.0) - 0.5) * 26.0 + grain;
            if d < mortar {
                val = 150.0 + grain * 0.5;
            } else if d < mortar * 2.5 {
                val *= 0.88 + 0.12 * ((d - mortar) / (mortar * 1.5));
            }
            write_grey(&mut out, ((y * width + x) * 4) as usize, val);
        }
    }
    out
}

/// Trowelled stucco / plaster / drywall: soft cloud and fine grit. No cracks — a
/// contour of low-frequency noise reads as a topographic map line at wall scale.
pub fn draw_plaster_tile(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0u8; (width * height * 4) as usize];
    for y in 0..height {
        for x in 0..width {
            let u = x as f32 / width as f32;
            let v = y as f32 / height as f32;
            let val = 210.0
                + (fbm_tiled(u, v, 3.0, 4) - 0.5) * 26.0
                + (fbm_tiled(u, v, 48.0, 3) - 0.5) * 14.0;
            write_grey(&mut out, ((y * width + x) * 4) as usize, val);
        }
    }
    out
}

/// Cobbles: a jittered 6×6 Voronoi of domed stones with dark sand joints.
pub fn draw_cobblestone_tile(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0u8; (width * height * 4) as usize];
    let n = 6.0f32;
    for y in 0..height {
        for x in 0..width {
            let u = x as f32 / width as f32;
            let v = y as f32 / height as f32;
            let (px, py) = (u * n, v * n);
            let (ix, iy) = (px.floor(), py.floor());
            let (mut d1, mut d2) = (9.0f32, 9.0f32);
            let (mut id_x, mut id_y) = (0.0f32, 0.0f32);
            for oy in -1..=1 {
                for ox in -1..=1 {
                    let (ox, oy) = (ox as f32, oy as f32);
                    let wx = wrap(ix + ox, n);
                    let wy = wrap(iy + oy, n);
                    let fx = ix + ox + 0.15 + 0.7 * hash(wx, wy, 1.0);
                    let fy = iy + oy + 0.15 + 0.7 * hash(wx, wy, 2.0);
                    let d = (px - fx).hypot(py - fy);
                    if d < d1 {
                        d2 = d1;
                        d1 = d;
                        id_x = wx;
                        id_y = wy;
                    } else if d < d2 {
                        d2 = d;
                    }
                }
            }
            let gap = d2 - d1;
            let grit = (fbm_tiled(u, v, 48.0, 3) - 0.5) * 18.0;
            let dome = 1.0 - (d1 / 0.75).min(1.0) * 0.25;
            let mut val = (200.0 + (hash(id_x, id_y, 5.0) - 0.5) * 30.0) * dome + grit;
            if gap < 0.08 {
                val = 100.0 + (gap / 0.08) * 60.0 + grit;
            }
            write_grey(&mut out, ((y * width + x) * 4) as usize, val);
        }
    }
    out
}

/// Barrel roof tiles: six staggered rows, each tile a half-cylinder with a shadowed lip.
pub fn draw_roof_tile_tile(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0u8; (width * height * 4) as usize];
    let (rows, cols) = (6.0f32, 5.0f32);
    for y in 0..height {
        for x in 0..width {
            let u = x as f32 / width as f32;
            let v = y as f32 / height as f32;
            let row = (v * rows).floor();
            let fv = v * rows - row;
            let cu = u * cols + (row % 2.0) * 0.5;
            let col = cu.floor();
            let fu = cu - col;
            let mut shade = 0.72 + 0.33 * (std::f32::consts::PI * fu).sin();
            if fv > 0.86 {
                shade *= 0.55 + ((1.0 - fv) / 0.14) * 0.3;
            }
            let tone = (hash(wrap(col, cols), row, 7.0) - 0.5) * 20.0;
            let val = (200.0 + tone) * shade + (fbm_tiled(u, v, 40.0, 3) - 0.5) * 14.0;
            write_grey(&mut out, ((y * width + x) * 4) as usize, val);
        }
    }
    out
}

/// Loop-pile carpet tiles (2×2 per texture): per-fibre speckle and a faint seam.
pub fn draw_carpet_tile(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0u8; (width * height * 4) as usize];
    for y in 0..height {
        for x in 0..width {
            let u = x as f32 / width as f32;
            let v = y as f32 / height as f32;
            let mut val = 200.0
                + (hash(x as f32, y as f32, 9.0) - 0.5) * 26.0
                + (fbm_tiled(u, v, 8.0, 3) - 0.5) * 14.0;
            let tu = (u * 2.0) % 1.0;
            let tv = (v * 2.0) % 1.0;
            if tu.min(1.0 - tu).min(tv.min(1.0 - tv)) < 0.006 {
                val *= 0.86;
            }
            write_grey(&mut out, ((y * width + x) * 4) as usize, val);
        }
    }
    out
}

/// Stretcher-bond brick: eight courses of four, per-brick tone, lighter mortar.
pub fn draw_brick_tile(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0u8; (width * height * 4) as usize];
    let (rows, cols, mortar) = (8.0f32, 4.0f32, 0.01f32);
    for y in 0..height {
        for x in 0..width {
            let u = x as f32 / width as f32;
            let v = y as f32 / height as f32;
            let row = (v * rows).floor();
            let fv = v * rows - row;
            let cu = u * cols + (row % 2.0) * 0.5;
            let col = cu.floor();
            let fu = cu - col;
            let d = (fu.min(1.0 - fu) / cols).min(fv.min(1.0 - fv) / rows);
            let val = if d < mortar {
                140.0 + (fbm_tiled(u, v, 64.0, 2) - 0.5) * 16.0
            } else {
                185.0
                    + (hash(wrap(col, cols), row, 11.0) - 0.5) * 40.0
                    + (fbm_tiled(u, v, 64.0, 3) - 0.5) * 20.0
            };
            write_grey(&mut out, ((y * width + x) * 4) as usize, val);
        }
    }
    out
}

fn srgb_to_linear(c: f32) -> f32 {
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

fn linear_to_srgb(c: f32) -> f32 {
    if c <= 0.0031308 {
        c * 12.92
    } else {
        1.055 * c.powf(1.0 / 2.4) - 0.055
    }
}

/// Turn a tile into pure detail: its luminance, rescaled so the linear mean is
/// `mean`. Colour is discarded on purpose — the GLB material already says what
/// colour the surface is, and a brown wood tile times a mapper's cedar brown is
/// darker and muddier than either meant.
pub fn normalize_detail_tile(data: &[u8], mean: f32) -> Vec<u8> {
    let count = data.len() / 4;
    let luma: Vec<f32> = (0..count)
        .map(|i| {
            let r = srgb_to_linear(data[i * 4] as f32 / 255.0);
            let g = srgb_to_linear(data[i * 4 + 1] as f32 / 255.0);
            let b = srgb_to_linear(data[i * 4 + 2] as f32 / 255.0);
            0.2126 * r + 0.7152 * g + 0.0722 * b
        })
        .collect();
    let sum: f64 = luma.iter().map(|&l| l as f64).sum();
    let scale = if sum > 0.0 {
        (mean as f64 * count as f64 / sum) as f32
    } else {
        0.0
    };
    // A high-contrast tile (hazard's black stripes) scaled to the mean would push
    // its highlights past 1 and clip, dragging the mean back down. Compress the
    // contrast about the mean instead, which keeps the mean exact.
    let peak = luma.iter().fold(0.0f32, |m, &l| m.max(l * scale));
    let squeeze = if peak > 1.0 {
        (1.0 - mean) / (peak - mean)
    } else {
        1.0
    };
    let mut out = vec![0u8; data.len()];
    for (i, l) in luma.iter().enumerate() {
        let l = mean + (l * scale - mean) * squeeze;
        let g = (linear_to_srgb(l.clamp(0.0, 1.0)) * 255.0).round() as u8;
        out[i * 4] = g;
        out[i * 4 + 1] = g;
        out[i * 4 + 2] = g;
        out[i * 4 + 3] = 255;
    }
    out
}

/// The rules both clients classify GLB materials by.
const GLB_SURFACES_JSON: &str =
    include_str!("../../../packages/core/src/modules/hassault/glb-surfaces.json");

struct SurfaceTable {
    default: MaterialKind,
    rules: Vec<(MaterialKind, Vec<String>)>,
    tile_scale: std::collections::HashMap<MaterialKind, f32>,
    /// `photoNormalScale`: how hard each photographed kind's normal map bites.
    normal_scale: std::collections::HashMap<MaterialKind, f32>,
    detail_mean: f32,
}

fn surface_table() -> &'static SurfaceTable {
    static TABLE: std::sync::OnceLock<SurfaceTable> = std::sync::OnceLock::new();
    TABLE.get_or_init(|| {
        let json: serde_json::Value =
            serde_json::from_str(GLB_SURFACES_JSON).expect("glb-surfaces.json should parse");
        let kind = |v: &serde_json::Value| {
            let name = v.as_str().expect("surface kind should be a string");
            MaterialKind::from_key(name)
                .unwrap_or_else(|| panic!("glb-surfaces.json names unknown kind {name}"))
        };
        let rules = json["rules"]
            .as_array()
            .expect("rules")
            .iter()
            .map(|r| {
                let m = r["match"]
                    .as_array()
                    .expect("match")
                    .iter()
                    .map(|s| s.as_str().expect("match entry").to_string())
                    .collect();
                (kind(&r["kind"]), m)
            })
            .collect();
        let tile_scale = json["tileScale"]
            .as_object()
            .expect("tileScale")
            .iter()
            .map(|(k, v)| {
                (
                    MaterialKind::from_key(k)
                        .unwrap_or_else(|| panic!("tileScale names unknown kind {k}")),
                    v.as_f64().expect("tile scale") as f32,
                )
            })
            .collect();
        SurfaceTable {
            default: kind(&json["default"]),
            rules,
            tile_scale,
            normal_scale: json["photoNormalScale"]
                .as_object()
                .expect("photoNormalScale")
                .iter()
                .map(|(k, v)| {
                    (
                        MaterialKind::from_key(k)
                            .unwrap_or_else(|| panic!("photoNormalScale names unknown kind {k}")),
                        v.as_f64().expect("normal scale") as f32,
                    )
                })
                .collect(),
            detail_mean: json["detailMean"].as_f64().expect("detailMean") as f32,
        }
    })
}

/// Linear mean every multiplied layer is normalised to (`detailMean`).
pub fn detail_mean() -> f32 {
    surface_table().detail_mean
}

/// Tactical PBR surface material types matching the Three.js material library.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum MaterialKind {
    None = 0,
    Asphalt = 1,
    Marble = 2,
    Concrete = 3,
    VaultSteel = 4,
    Hazard = 5,
    Wood = 6,
    Crate = 7,
    Container = 8,
    Glass = 9,
    Gold = 10,
    SiteA = 11,
    SiteB = 12,
    Masonry = 13,
    Plaster = 14,
    Cobblestone = 15,
    RoofTile = 16,
    Carpet = 17,
    Brick = 18,
    // Photographed surfaces, matched only by a map's own infixed material names
    // (`dust2_`, `mirage_`, `inferno_`, `nuke_`, `office_`, `bank_`, `assault_`).
    // Kind `18 + n` has its albedo
    // in layer `17 + n` and its normal and roughness in layer `17 + n + PHOTO_COUNT`.
    Limewash = 19,
    Sandstone = 20,
    Paving = 21,
    Dunesand = 22,
    Cedar = 23,
    SoukCrate = 24,
    RustIron = 25,
    Burlap = 26,
    Glaze = 27,
    // Nuke's: an industrial plant.
    CastConcrete = 28,
    SlabConcrete = 29,
    Corrugated = 30,
    PaintedMetal = 31,
    TreadPlate = 32,
    // Office's, Bank's and Assault's: indoors, and a warehouse yard.
    YardAsphalt = 33,
    CarpetTile = 34,
    CeramicTile = 35,
    PolishedMarble = 36,
    RedBrick = 37,
    WallPlaster = 38,
    // G7's: Office's ceilings and stainless, Bank's facade and joinery, and
    // Facility's and Junk Flea's own (`facility_`, `junkflea_`) materials.
    CeilingTile = 39,
    BrushedSteel = 40,
    LimestoneBlock = 41,
    PolishedWood = 42,
    WetMud = 43,
}

impl MaterialKind {
    /// The kind's key in `glb-surfaces.json` (the browser's `SurfaceKind`).
    pub fn from_key(key: &str) -> Option<Self> {
        Some(match key {
            "none" => MaterialKind::None,
            "asphalt" => MaterialKind::Asphalt,
            "marble" => MaterialKind::Marble,
            "concrete" => MaterialKind::Concrete,
            "vault_steel" => MaterialKind::VaultSteel,
            "hazard" => MaterialKind::Hazard,
            "wood" => MaterialKind::Wood,
            "crate" => MaterialKind::Crate,
            "container" => MaterialKind::Container,
            "glass" => MaterialKind::Glass,
            "gold" => MaterialKind::Gold,
            "site_a" => MaterialKind::SiteA,
            "site_b" => MaterialKind::SiteB,
            "masonry" => MaterialKind::Masonry,
            "plaster" => MaterialKind::Plaster,
            "cobblestone" => MaterialKind::Cobblestone,
            "roof_tile" => MaterialKind::RoofTile,
            "carpet" => MaterialKind::Carpet,
            "brick" => MaterialKind::Brick,
            "limewash" => MaterialKind::Limewash,
            "sandstone" => MaterialKind::Sandstone,
            "paving" => MaterialKind::Paving,
            "dunesand" => MaterialKind::Dunesand,
            "cedar" => MaterialKind::Cedar,
            "souk_crate" => MaterialKind::SoukCrate,
            "rust_iron" => MaterialKind::RustIron,
            "burlap" => MaterialKind::Burlap,
            "glaze" => MaterialKind::Glaze,
            "cast_concrete" => MaterialKind::CastConcrete,
            "slab_concrete" => MaterialKind::SlabConcrete,
            "corrugated" => MaterialKind::Corrugated,
            "painted_metal" => MaterialKind::PaintedMetal,
            "tread_plate" => MaterialKind::TreadPlate,
            "yard_asphalt" => MaterialKind::YardAsphalt,
            "carpet_tile" => MaterialKind::CarpetTile,
            "ceramic_tile" => MaterialKind::CeramicTile,
            "polished_marble" => MaterialKind::PolishedMarble,
            "red_brick" => MaterialKind::RedBrick,
            "wall_plaster" => MaterialKind::WallPlaster,
            "ceiling_tile" => MaterialKind::CeilingTile,
            "brushed_steel" => MaterialKind::BrushedSteel,
            "limestone_block" => MaterialKind::LimestoneBlock,
            "polished_wood" => MaterialKind::PolishedWood,
            "wet_mud" => MaterialKind::WetMud,
            _ => return None,
        })
    }

    pub fn layer_index(&self) -> u32 {
        match self {
            MaterialKind::None => 0,
            other => *other as u32 - 1,
        }
    }

    pub fn roughness(&self) -> f32 {
        match self {
            MaterialKind::None => 0.8,
            MaterialKind::Asphalt => 0.88,
            MaterialKind::Marble => 0.16,
            MaterialKind::Concrete => 0.75,
            MaterialKind::VaultSteel => 0.32,
            MaterialKind::Hazard => 0.45,
            MaterialKind::Wood => 0.32,
            MaterialKind::Crate => 0.65,
            MaterialKind::Container => 0.58,
            MaterialKind::Glass => 0.06,
            MaterialKind::Gold => 0.20,
            MaterialKind::SiteA | MaterialKind::SiteB => 0.70,
            MaterialKind::Masonry => 0.85,
            MaterialKind::Plaster => 0.90,
            MaterialKind::Cobblestone => 0.80,
            MaterialKind::RoofTile => 0.70,
            MaterialKind::Carpet => 0.95,
            MaterialKind::Brick => 0.85,
            // A photo kind's roughness is its map; these are what a map reads
            // as on average, for anything that wants a number without sampling.
            MaterialKind::Limewash | MaterialKind::Sandstone | MaterialKind::Dunesand => 0.9,
            MaterialKind::Paving => 0.8,
            MaterialKind::Cedar | MaterialKind::SoukCrate => 0.7,
            MaterialKind::RustIron => 0.6,
            MaterialKind::Burlap => 0.95,
            MaterialKind::Glaze => 0.35,
            MaterialKind::CastConcrete | MaterialKind::SlabConcrete => 0.8,
            MaterialKind::Corrugated => 0.55,
            MaterialKind::PaintedMetal => 0.5,
            MaterialKind::TreadPlate => 0.4,
            MaterialKind::YardAsphalt => 0.85,
            MaterialKind::CarpetTile => 0.95,
            MaterialKind::CeramicTile => 0.3,
            MaterialKind::PolishedMarble => 0.15,
            MaterialKind::RedBrick => 0.8,
            MaterialKind::WallPlaster => 0.7,
            MaterialKind::CeilingTile => 0.9,
            MaterialKind::BrushedSteel => 0.35,
            MaterialKind::LimestoneBlock => 0.75,
            MaterialKind::PolishedWood => 0.3,
            MaterialKind::WetMud => 0.6,
        }
    }

    pub fn metalness(&self) -> f32 {
        match self {
            MaterialKind::None => 0.0,
            MaterialKind::Asphalt => 0.05,
            MaterialKind::Marble => 0.06,
            MaterialKind::Concrete => 0.08,
            MaterialKind::VaultSteel => 0.88,
            MaterialKind::Hazard => 0.12,
            MaterialKind::Wood => 0.04,
            MaterialKind::Crate => 0.20,
            MaterialKind::Container => 0.45,
            MaterialKind::Glass => 0.12,
            MaterialKind::Gold => 0.95,
            MaterialKind::SiteA | MaterialKind::SiteB => 0.0,
            MaterialKind::Masonry
            | MaterialKind::Plaster
            | MaterialKind::Cobblestone
            | MaterialKind::RoofTile
            | MaterialKind::Brick => 0.02,
            MaterialKind::Carpet => 0.0,
            MaterialKind::RustIron => 0.5,
            MaterialKind::CastConcrete | MaterialKind::SlabConcrete => 0.04,
            MaterialKind::Corrugated => 0.45,
            MaterialKind::PaintedMetal => 0.55,
            MaterialKind::TreadPlate => 0.85,
            MaterialKind::CarpetTile => 0.0,
            MaterialKind::BrushedSteel => 0.85,
            MaterialKind::CeilingTile
            | MaterialKind::LimestoneBlock
            | MaterialKind::PolishedWood
            | MaterialKind::WetMud => 0.02,
            MaterialKind::PolishedMarble => 0.04,
            MaterialKind::YardAsphalt
            | MaterialKind::CeramicTile
            | MaterialKind::RedBrick
            | MaterialKind::WallPlaster => 0.02,
            MaterialKind::Limewash
            | MaterialKind::Sandstone
            | MaterialKind::Paving
            | MaterialKind::Dunesand
            | MaterialKind::Cedar
            | MaterialKind::SoukCrate
            | MaterialKind::Burlap
            | MaterialKind::Glaze => 0.02,
        }
    }

    /// True for a surface backed by photographed maps.
    pub fn is_photo(&self) -> bool {
        *self as u32 > GENERATED_LAYERS
    }

    /// The layer holding this kind's normal (x, y) and roughness, for a photo kind.
    pub fn detail_layer(&self) -> Option<u32> {
        self.is_photo().then(|| self.layer_index() + PHOTO_COUNT)
    }

    /// World units per repeat of the kind's tile (`tileScale`).
    pub fn tile_scale(&self) -> f32 {
        surface_table().tile_scale.get(self).copied().unwrap_or(4.0)
    }

    /// First `glb-surfaces.json` rule whose substring is in the lowercased name.
    pub fn from_name(name: &str) -> Self {
        let lower = name.to_ascii_lowercase();
        let table = surface_table();
        table
            .rules
            .iter()
            .find(|(_, matches)| matches.iter().any(|m| lower.contains(m.as_str())))
            .map(|(kind, _)| *kind)
            .unwrap_or(table.default)
    }
}

/// Every layer of the texture array, in `MaterialKind::layer_index` order.
///
/// The layers the shader *multiplies* the albedo by are normalised to grey detail
/// (`normalize_detail_tile`): every map on this client is a GLB whose materials
/// carry their own colour, and the tile's job is the joints and grain, not a
/// second opinion about the hue. Glass (8) and the site decals (10, 11) are
/// blended by their own colour and alpha instead, so they stay as drawn.
/// Synthesizes a packed tangent-space normal + micro-roughness detail layer from a
/// procedural tile's luminance using a wrap-around 3x3 Sobel operator, encoded into
/// sRGB channels identically to `photo_layers` (`R = nx`, `G = ny`, `B = roughness`).
pub fn generate_detail_normal_roughness_tile(
    albedo_data: &[u8],
    width: u32,
    height: u32,
    normal_strength: f32,
    base_roughness: f32,
    roughness_contrast: f32,
    invert_roughness: bool,
) -> Vec<u8> {
    let w = width as usize;
    let h = height as usize;
    let mut luma = vec![0.0f32; w * h];
    for i in 0..(w * h) {
        let r = albedo_data[i * 4] as f32;
        let g = albedo_data[i * 4 + 1] as f32;
        let b = albedo_data[i * 4 + 2] as f32;
        luma[i] = (0.299 * r + 0.587 * g + 0.114 * b) / 255.0;
    }

    let sample = |x: isize, y: isize| -> f32 {
        let wx = ((x % w as isize) + w as isize) as usize % w;
        let wy = ((y % h as isize) + h as isize) as usize % h;
        luma[wy * w + wx]
    };

    let mut out = vec![0u8; w * h * 4];
    for y in 0..h {
        for x in 0..w {
            let ix = x as isize;
            let iy = y as isize;
            let tl = sample(ix - 1, iy - 1);
            let tc = sample(ix, iy - 1);
            let tr = sample(ix + 1, iy - 1);
            let ml = sample(ix - 1, iy);
            let mc = sample(ix, iy);
            let mr = sample(ix + 1, iy);
            let bl = sample(ix - 1, iy + 1);
            let bc = sample(ix, iy + 1);
            let br = sample(ix + 1, iy + 1);

            let dx = (tr + 2.0 * mr + br - (tl + 2.0 * ml + bl)) * normal_strength;
            let dy = (bl + 2.0 * bc + br - (tl + 2.0 * tc + tr)) * normal_strength;
            let inv_len = 1.0 / (dx * dx + dy * dy + 1.0).sqrt();
            let mut nx = -dx * inv_len;
            let mut ny = -dy * inv_len;
            let len_xy = (nx * nx + ny * ny).sqrt();
            if len_xy > 0.98 {
                let k = 0.98 / len_xy;
                nx *= k;
                ny *= k;
            }

            let delta = if invert_roughness { 0.5 - mc } else { mc - 0.5 };
            let rough = (base_roughness + delta * roughness_contrast).clamp(0.04, 1.0);

            let idx = (y * w + x) * 4;
            out[idx] = (linear_to_srgb(nx * 0.5 + 0.5) * 255.0 + 0.5) as u8;
            out[idx + 1] = (linear_to_srgb(ny * 0.5 + 0.5) * 255.0 + 0.5) as u8;
            out[idx + 2] = (linear_to_srgb(rough) * 255.0 + 0.5) as u8;
            out[idx + 3] = 255;
        }
    }
    out
}

pub fn texture_layers(size: u32) -> Vec<Vec<u8>> {
    let mean = detail_mean();
    let detail = |tile: &[u8]| normalize_detail_tile(tile, mean);

    // Raw procedural tiles alongside their normal/roughness generation parameters:
    // (raw_tile, is_normalised_albedo, normal_strength, base_roughness, roughness_contrast, invert_roughness)
    let raw_specs: Vec<(Vec<u8>, bool, f32, f32, f32, bool)> = vec![
        (draw_asphalt_tile(size, size), true, 3.2, 0.88, 0.22, true),
        (draw_marble_tile(size, size), true, 1.8, 0.16, 0.35, true),
        (draw_concrete_tile(size, size), true, 2.8, 0.75, 0.25, true),
        (
            draw_vault_steel_tile(size, size),
            true,
            2.4,
            0.32,
            0.20,
            true,
        ),
        (draw_hazard_tile(size, size), true, 1.6, 0.45, 0.18, true),
        (draw_wood_tile(size, size), true, 2.5, 0.32, 0.22, true),
        (
            draw_tactical_crate_tile(size, size),
            true,
            3.0,
            0.65,
            0.25,
            true,
        ),
        (draw_container_tile(size, size), true, 3.8, 0.58, 0.28, true),
        (draw_glass_tile(size, size), false, 0.4, 0.06, 0.04, false),
        (draw_gold_tile(size, size), true, 1.8, 0.20, 0.14, true),
        (
            draw_site_decal_tile('A', size, size),
            false,
            0.5,
            0.70,
            0.10,
            false,
        ),
        (
            draw_site_decal_tile('B', size, size),
            false,
            0.5,
            0.70,
            0.10,
            false,
        ),
        (draw_masonry_tile(size, size), true, 3.4, 0.85, 0.26, true),
        (draw_plaster_tile(size, size), true, 2.0, 0.90, 0.18, true),
        (
            draw_cobblestone_tile(size, size),
            true,
            4.0,
            0.80,
            0.30,
            true,
        ),
        (draw_roof_tile_tile(size, size), true, 3.6, 0.70, 0.24, true),
        (draw_carpet_tile(size, size), true, 2.6, 0.95, 0.12, true),
        (draw_brick_tile(size, size), true, 3.5, 0.85, 0.25, false),
    ];

    let albedos: Vec<Vec<u8>> = raw_specs
        .iter()
        .map(|(raw, norm, _, _, _, _)| if *norm { detail(raw) } else { raw.clone() })
        .collect();

    let gen_details: Vec<Vec<u8>> = raw_specs
        .iter()
        .map(|(raw, _, strength, base_r, contrast, inv)| {
            generate_detail_normal_roughness_tile(
                raw, size, size, *strength, *base_r, *contrast, *inv,
            )
        })
        .collect();

    albedos
        .into_iter()
        .chain(photo_layers(size))
        .chain(gen_details)
        .collect()
}

/// One photographed surface's three maps, embedded: the client has no asset
/// directory and fetches nothing, so these ride in the binary like the weapon
/// models do. WebP, which the `image` crate here already decodes.
struct PhotoSet {
    color: &'static [u8],
    normal: &'static [u8],
    rough: &'static [u8],
}

macro_rules! photo_set {
    ($kind:literal) => {
        PhotoSet {
            color: include_bytes!(concat!("../../web/public/maps/textures/", $kind, "_c.webp")),
            normal: include_bytes!(concat!("../../web/public/maps/textures/", $kind, "_n.webp")),
            rough: include_bytes!(concat!("../../web/public/maps/textures/", $kind, "_r.webp")),
        }
    };
}

/// The photographed kinds in layer order.
const PHOTO_KINDS: [MaterialKind; PHOTO_COUNT as usize] = [
    MaterialKind::Limewash,
    MaterialKind::Sandstone,
    MaterialKind::Paving,
    MaterialKind::Dunesand,
    MaterialKind::Cedar,
    MaterialKind::SoukCrate,
    MaterialKind::RustIron,
    MaterialKind::Burlap,
    MaterialKind::Glaze,
    MaterialKind::CastConcrete,
    MaterialKind::SlabConcrete,
    MaterialKind::Corrugated,
    MaterialKind::PaintedMetal,
    MaterialKind::TreadPlate,
    MaterialKind::YardAsphalt,
    MaterialKind::CarpetTile,
    MaterialKind::CeramicTile,
    MaterialKind::PolishedMarble,
    MaterialKind::RedBrick,
    MaterialKind::WallPlaster,
    MaterialKind::CeilingTile,
    MaterialKind::BrushedSteel,
    MaterialKind::LimestoneBlock,
    MaterialKind::PolishedWood,
    MaterialKind::WetMud,
];

/// In `MaterialKind` order, from Limewash.
static PHOTO_SETS: [PhotoSet; PHOTO_COUNT as usize] = [
    photo_set!("limewash"),
    photo_set!("sandstone"),
    photo_set!("paving"),
    photo_set!("dunesand"),
    photo_set!("cedar"),
    photo_set!("souk_crate"),
    photo_set!("rust_iron"),
    photo_set!("burlap"),
    photo_set!("glaze"),
    photo_set!("cast_concrete"),
    photo_set!("slab_concrete"),
    photo_set!("corrugated"),
    photo_set!("painted_metal"),
    photo_set!("tread_plate"),
    photo_set!("yard_asphalt"),
    photo_set!("carpet_tile"),
    photo_set!("ceramic_tile"),
    photo_set!("polished_marble"),
    photo_set!("red_brick"),
    photo_set!("wall_plaster"),
    photo_set!("ceiling_tile"),
    photo_set!("brushed_steel"),
    photo_set!("limestone_block"),
    photo_set!("polished_wood"),
    photo_set!("wet_mud"),
];

/// Decode an embedded WebP to RGBA8 at `size` x `size`.
fn decode_square(bytes: &[u8], size: u32) -> Option<Vec<u8>> {
    let img = image::load_from_memory_with_format(bytes, image::ImageFormat::WebP)
        .ok()?
        .to_rgba8();
    if img.width() == size && img.height() == size {
        return Some(img.into_raw());
    }
    Some(
        image::imageops::resize(&img, size, size, image::imageops::FilterType::Lanczos3).into_raw(),
    )
}

/// The photographed surfaces' layers: every albedo, then every detail.
///
/// **Albedo** layers are normalised at build time (`hassault_process_textures.py`)
/// so a surface averages back to its authored colour once the shader's `* 1.5`
/// is applied, exactly as the generated tiles do; they are stored as they come.
///
/// **Detail** layers carry data, not colour: tangent-space normal x and y in red
/// and green, roughness in blue. The array is `Rgba8UnormSrgb`, which decodes on
/// sampling, so each value is stored *encoded*: sampling hands back exactly the
/// number put in, and the mip chain (built in sRGB space, so it averages the
/// decoded values) averages the data and not its encoding. That is the same
/// array, bind group and sampler as every other surface, so nothing in the
/// renderer changes. The normal's green is flipped, because the maps are OpenGL
/// convention (+Y up the image) and a texture's row 0 is the top here.
fn photo_layers(size: u32) -> Vec<Vec<u8>> {
    let mean = detail_mean();
    let flat_albedo = vec![(linear_to_srgb(mean) * 255.0 + 0.5) as u8; (size * size * 4) as usize];
    let mut albedos = Vec::with_capacity(PHOTO_COUNT as usize);
    let mut details = Vec::with_capacity(PHOTO_COUNT as usize);
    for (set, kind) in PHOTO_SETS.iter().zip(PHOTO_KINDS) {
        // The kind's normal strength, baked in: a layer is the same for every
        // pixel that samples it, so there is nothing for the shader to scale.
        let strength = surface_table()
            .normal_scale
            .get(&kind)
            .copied()
            .unwrap_or(1.0);
        albedos.push(decode_square(set.color, size).unwrap_or_else(|| {
            let mut flat = flat_albedo.clone();
            flat.chunks_exact_mut(4).for_each(|px| px[3] = 255);
            flat
        }));
        let normal = decode_square(set.normal, size);
        let rough = decode_square(set.rough, size);
        let mut detail = vec![0u8; (size * size * 4) as usize];
        for (i, px) in detail.chunks_exact_mut(4).enumerate() {
            let (nx, ny) = match &normal {
                Some(n) => {
                    let x = (n[i * 4] as f32 / 255.0 * 2.0 - 1.0) * strength;
                    let y = -(n[i * 4 + 1] as f32 / 255.0 * 2.0 - 1.0) * strength;
                    // Stronger than 1 must still be a normal: keep xy inside the disc.
                    let len = (x * x + y * y).sqrt();
                    let k = if len > 0.98 { 0.98 / len } else { 1.0 };
                    ((x * k) * 0.5 + 0.5, (y * k) * 0.5 + 0.5)
                }
                None => (0.5, 0.5),
            };
            let r = match &rough {
                Some(r) => r[i * 4] as f32 / 255.0,
                None => 0.8,
            };
            for (out, v) in px.iter_mut().zip([nx, ny, r]) {
                *out = (linear_to_srgb(v) * 255.0 + 0.5) as u8;
            }
            px[3] = 255;
        }
        details.push(detail);
    }
    albedos.into_iter().chain(details).collect()
}

/// Helper to construct the complete 2D Texture Array for wgpu.
///
/// **Mipmapped**, which it was not: a single-level array sampled across a floor
/// seen at a grazing angle picks one texel per pixel near enough at random, so
/// every modelled map's asphalt and marble boiled as you walked — the artefact
/// `mipmap.rs` was written to remove from the cube maps, left in place here.
/// The chain is built per layer in **sRGB** space, because the array is
/// `Rgba8UnormSrgb` and averaging the encoded bytes darkens with distance.
///
/// `size` is the texture-quality setting's edge and `anisotropy` its filtering
/// row; both are clamped to what makes sense rather than trusted.
pub fn build_pbr_texture_array(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    size: u32,
    anisotropy: u16,
) -> (wgpu::Texture, wgpu::TextureView, wgpu::Sampler) {
    let size = size.clamp(32, 1024).next_power_of_two();
    let levels_per_layer: Vec<Vec<(u32, u32, Vec<u8>)>> = texture_layers(size)
        .into_iter()
        .map(|layer| crate::mipmap::chain(layer, size, size, crate::mipmap::Space::Srgb))
        .collect();
    let mip_level_count = levels_per_layer
        .first()
        .map(|l| l.len() as u32)
        .unwrap_or(1);

    let texture = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("pbr_texture_array"),
        size: wgpu::Extent3d {
            width: size,
            height: size,
            depth_or_array_layers: LAYER_COUNT,
        },
        mip_level_count,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8UnormSrgb,
        usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
        view_formats: &[],
    });

    for (layer_idx, levels) in levels_per_layer.iter().enumerate() {
        for (level, (w, h, data)) in levels.iter().enumerate() {
            queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &texture,
                    mip_level: level as u32,
                    origin: wgpu::Origin3d {
                        x: 0,
                        y: 0,
                        z: layer_idx as u32,
                    },
                    aspect: wgpu::TextureAspect::All,
                },
                data,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(w * 4),
                    rows_per_image: Some(*h),
                },
                wgpu::Extent3d {
                    width: *w,
                    height: *h,
                    depth_or_array_layers: 1,
                },
            );
        }
    }

    let view = texture.create_view(&wgpu::TextureViewDescriptor {
        label: Some("pbr_texture_array_view"),
        dimension: Some(wgpu::TextureViewDimension::D2Array),
        ..Default::default()
    });

    let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
        label: Some("pbr_texture_array_sampler"),
        address_mode_u: wgpu::AddressMode::Repeat,
        address_mode_v: wgpu::AddressMode::Repeat,
        address_mode_w: wgpu::AddressMode::ClampToEdge,
        mag_filter: wgpu::FilterMode::Linear,
        min_filter: wgpu::FilterMode::Linear,
        // All three `Linear`, which `anisotropy_clamp > 1` requires — see
        // `mipmap::ANISOTROPY`.
        mipmap_filter: wgpu::MipmapFilterMode::Linear,
        anisotropy_clamp: anisotropy.clamp(1, 16),
        ..Default::default()
    });

    (texture, view, sampler)
}
/// The environment the pbr group binds next to the surface array: the map's
/// prefiltered sky cube, the DFG table and their sampler (`environment.rs`).
/// Cloned into the texture-quality worker, which rebuilds the group around a
/// new array and must keep the same environment.
#[derive(Clone)]
pub struct EnvironmentViews {
    pub cube: wgpu::TextureView,
    pub sampler: wgpu::Sampler,
    pub lut: wgpu::TextureView,
}

impl EnvironmentViews {
    pub fn of(environment: &crate::environment::Environment) -> EnvironmentViews {
        EnvironmentViews {
            cube: environment.cube_view.clone(),
            sampler: environment.sampler.clone(),
            lut: environment.lut_view.clone(),
        }
    }
}

pub struct PbrResources {
    pub layout: wgpu::BindGroupLayout,
    pub bind_group: wgpu::BindGroup,
    pub _pbr_texture: wgpu::Texture,
}

impl PbrResources {
    /// At the texture-quality setting's edge and the filtering row's anisotropy,
    /// around the map's environment.
    pub fn with_quality(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        size: u32,
        anisotropy: u16,
        environment: &EnvironmentViews,
    ) -> Self {
        let layout = bind_group_layout(device);
        let (bind_group, pbr_texture) =
            bind_group_around(device, queue, &layout, size, anisotropy, environment);
        Self {
            layout,
            bind_group,
            _pbr_texture: pbr_texture,
        }
    }
}

pub fn bind_group_layout(device: &wgpu::Device) -> wgpu::BindGroupLayout {
    device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("pbr-layout"),
        entries: &[
            wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: true },
                    view_dimension: wgpu::TextureViewDimension::D2Array,
                    multisampled: false,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 1,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                count: None,
            },
            // The map's prefiltered environment cube (`environment.rs`).
            wgpu::BindGroupLayoutEntry {
                binding: 2,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: true },
                    view_dimension: wgpu::TextureViewDimension::Cube,
                    multisampled: false,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 3,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                count: None,
            },
            // three's DFG table (`dfg_lut.rs`), read with the same sampler.
            wgpu::BindGroupLayoutEntry {
                binding: 4,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: true },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            },
        ],
    })
}

/// The group at the default texture quality, around an environment built from
/// the modelled maps' default sky: for the preview examples, which draw one map
/// and have no atmosphere of their own to hand. The bind group keeps the
/// environment's textures alive; the third value is that environment, for a
/// caller that wants to point it at another sky.
pub fn bind_group(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    layout: &wgpu::BindGroupLayout,
) -> (
    wgpu::BindGroup,
    wgpu::Texture,
    crate::environment::Environment,
) {
    let environment =
        crate::environment::Environment::new(device, queue, &crate::atmosphere::Atmosphere::GLTF);
    let (bind_group, texture) = bind_group_around(
        device,
        queue,
        layout,
        TEXTURE_SIZE,
        crate::mipmap::ANISOTROPY,
        &EnvironmentViews::of(&environment),
    );
    (bind_group, texture, environment)
}

/// Generate the surface array at `size` and bind it with `environment`.
pub fn bind_group_around(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    layout: &wgpu::BindGroupLayout,
    size: u32,
    anisotropy: u16,
    environment: &EnvironmentViews,
) -> (wgpu::BindGroup, wgpu::Texture) {
    let (pbr_tex, pbr_view, pbr_sampler) = build_pbr_texture_array(device, queue, size, anisotropy);
    let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("pbr-bind-group"),
        layout,
        entries: &[
            wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::TextureView(&pbr_view),
            },
            wgpu::BindGroupEntry {
                binding: 1,
                resource: wgpu::BindingResource::Sampler(&pbr_sampler),
            },
            wgpu::BindGroupEntry {
                binding: 2,
                resource: wgpu::BindingResource::TextureView(&environment.cube),
            },
            wgpu::BindGroupEntry {
                binding: 3,
                resource: wgpu::BindingResource::Sampler(&environment.sampler),
            },
            wgpu::BindGroupEntry {
                binding: 4,
                resource: wgpu::BindingResource::TextureView(&environment.lut),
            },
        ],
    });
    (bg, pbr_tex)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_all_procedural_textures_generate_valid_pixels() {
        let size = 64;
        let textures = [
            ("asphalt", draw_asphalt_tile(size, size)),
            ("marble", draw_marble_tile(size, size)),
            ("concrete", draw_concrete_tile(size, size)),
            ("vault_steel", draw_vault_steel_tile(size, size)),
            ("hazard", draw_hazard_tile(size, size)),
            ("wood", draw_wood_tile(size, size)),
            ("crate", draw_tactical_crate_tile(size, size)),
            ("container", draw_container_tile(size, size)),
            ("glass", draw_glass_tile(size, size)),
            ("gold", draw_gold_tile(size, size)),
            ("site_a", draw_site_decal_tile('A', size, size)),
            ("site_b", draw_site_decal_tile('B', size, size)),
        ];

        for (name, buf) in textures {
            assert_eq!(buf.len(), (size * size * 4) as usize, "{name} buffer size");
            let non_zero = buf.iter().any(|&b| b > 0);
            assert!(non_zero, "{name} must contain non-zero pixel data");
        }
    }

    const GLB_VECTORS: &str = include_str!(
        "../../../packages/core/src/modules/hassault/__tests__/glb-surface-vectors.json"
    );

    fn glb_vectors() -> serde_json::Value {
        serde_json::from_str(GLB_VECTORS).expect("glb-surface-vectors.json should parse")
    }

    #[test]
    fn glb_materials_classify_as_the_browser_does() {
        let v = glb_vectors();
        let cases = v["classify"].as_array().expect("classify");
        assert!(
            cases.len() > 100,
            "the fixture should carry every bundled map material"
        );
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let want = MaterialKind::from_key(case["kind"].as_str().unwrap()).unwrap();
            assert_eq!(MaterialKind::from_name(name), want, "{name}");
        }
    }

    #[test]
    fn glb_planar_uvs_match_the_browser() {
        for case in glb_vectors()["uvs"].as_array().expect("uvs") {
            let f = |k: &str| -> Vec<f32> {
                case[k]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|x| x.as_f64().unwrap() as f32)
                    .collect()
            };
            let (p, n, uv) = (f("p"), f("n"), f("uv"));
            let got = crate::world3d::glb_planar_uv(
                [p[0], p[1], p[2]],
                [n[0], n[1], n[2]],
                case["scale"].as_f64().unwrap() as f32,
            );
            assert!(
                (got[0] - uv[0]).abs() < 1e-5 && (got[1] - uv[1]).abs() < 1e-5,
                "{case}"
            );
        }
    }

    fn linear_mean(tile: &[u8]) -> f32 {
        let n = tile.len() / 4;
        (0..n)
            .map(|i| srgb_to_linear(tile[i * 4] as f32 / 255.0))
            .sum::<f32>()
            / n as f32
    }

    #[test]
    fn multiplied_layers_are_grey_detail_at_the_shared_mean() {
        let layers = texture_layers(64);
        assert_eq!(layers.len(), LAYER_COUNT as usize);
        // The generated surfaces only: the photographed ones carry colour and data.
        for (i, layer) in layers.iter().enumerate().take(GENERATED_LAYERS as usize) {
            // Glass and the site decals are blended by their own colour, not multiplied.
            if matches!(i, 8 | 10 | 11) {
                continue;
            }
            let mean = linear_mean(layer);
            assert!((mean - detail_mean()).abs() < 0.03, "layer {i} mean {mean}");
            assert!(
                layer.chunks(4).all(|p| p[0] == p[1] && p[1] == p[2]),
                "layer {i} should be grey"
            );
        }
    }

    #[test]
    fn photographed_albedos_average_to_the_shared_mean_per_channel() {
        let layers = texture_layers(64);
        for i in GENERATED_LAYERS as usize..(GENERATED_LAYERS + PHOTO_COUNT) as usize {
            let layer = &layers[i];
            assert_eq!(layer.len(), 64 * 64 * 4, "layer {i}");
            for c in 0..3 {
                let mean = layer
                    .chunks(4)
                    .map(|p| srgb_to_linear(p[c] as f32 / 255.0))
                    .sum::<f32>()
                    / (64.0 * 64.0);
                // Resizing to 64 and the codec move it a little; `* 1.5` must still land on ~1.
                assert!(
                    (mean - detail_mean()).abs() < 0.03,
                    "layer {i} channel {c} mean {mean}"
                );
            }
        }
    }

    #[test]
    fn photographed_details_decode_to_unit_normals_and_roughness() {
        let layers = texture_layers(64);
        let first = (GENERATED_LAYERS + PHOTO_COUNT) as usize;
        let mut moved = 0;
        for i in first..first + PHOTO_COUNT as usize {
            let layer = &layers[i];
            for p in layer.chunks(4) {
                let nx = srgb_to_linear(p[0] as f32 / 255.0) * 2.0 - 1.0;
                let ny = srgb_to_linear(p[1] as f32 / 255.0) * 2.0 - 1.0;
                let rough = srgb_to_linear(p[2] as f32 / 255.0);
                // A normal map's xy is inside the unit disc (a little over from the codec).
                assert!(nx * nx + ny * ny < 1.1, "layer {i}: ({nx}, {ny})");
                assert!((0.0..=1.0).contains(&rough), "layer {i} roughness {rough}");
                assert_eq!(p[3], 255);
                if nx.abs() > 0.05 || ny.abs() > 0.05 {
                    moved += 1;
                }
            }
        }
        assert!(moved > 1000, "only {moved} texels have any slope");
    }

    #[test]
    fn generated_details_decode_to_unit_normals_and_roughness() {
        let layers = texture_layers(64);
        let first = GENERATED_DETAIL_BASE as usize;
        let mut moved = 0;
        for i in first..first + GENERATED_LAYERS as usize {
            let layer = &layers[i];
            for p in layer.chunks(4) {
                let nx = srgb_to_linear(p[0] as f32 / 255.0) * 2.0 - 1.0;
                let ny = srgb_to_linear(p[1] as f32 / 255.0) * 2.0 - 1.0;
                let rough = srgb_to_linear(p[2] as f32 / 255.0);
                assert!(nx * nx + ny * ny < 1.05, "layer {i}: ({nx}, {ny})");
                assert!((0.0..=1.0).contains(&rough), "layer {i} roughness {rough}");
                assert_eq!(p[3], 255);
                if nx.abs() > 0.05 || ny.abs() > 0.05 {
                    moved += 1;
                }
            }
        }
        assert!(moved > 1000, "only {moved} generated texels have any slope");
    }

    #[test]
    fn photo_kinds_point_at_their_own_layers() {
        for (n, key) in [
            "limewash",
            "sandstone",
            "paving",
            "dunesand",
            "cedar",
            "souk_crate",
            "rust_iron",
            "burlap",
            "glaze",
            "cast_concrete",
            "slab_concrete",
            "corrugated",
            "painted_metal",
            "tread_plate",
            "yard_asphalt",
            "carpet_tile",
            "ceramic_tile",
            "polished_marble",
            "red_brick",
            "wall_plaster",
            "ceiling_tile",
            "brushed_steel",
            "limestone_block",
            "polished_wood",
            "wet_mud",
        ]
        .iter()
        .enumerate()
        {
            let kind = MaterialKind::from_key(key).unwrap();
            assert!(kind.is_photo(), "{key}");
            assert_eq!(kind.layer_index(), GENERATED_LAYERS + n as u32, "{key}");
            assert_eq!(
                kind.detail_layer(),
                Some(GENERATED_LAYERS + PHOTO_COUNT + n as u32),
                "{key}"
            );
            assert!(kind.detail_layer().unwrap() < LAYER_COUNT);
        }
        assert!(!MaterialKind::Brick.is_photo());
        assert_eq!(MaterialKind::Brick.detail_layer(), None);
    }

    #[test]
    fn only_the_modelled_maps_own_materials_are_photographed() {
        // Another map's `wood_crate` or `sandstone_ochre` must not change.
        for name in [
            "mat_wood_crate",
            "mat_sandstone_ochre",
            "Mat_Wood_Crate",
            "mat_canopy_crimson",
        ] {
            assert!(!MaterialKind::from_name(name).is_photo(), "{name}");
        }
        assert_eq!(
            MaterialKind::from_name("mat_dust2_sandstone_ochre"),
            MaterialKind::Sandstone
        );
        assert_eq!(
            MaterialKind::from_name("mat_dust2_sandstone_light"),
            MaterialKind::Limewash
        );
        assert_eq!(
            MaterialKind::from_name("mat_dust2_limestone_paving"),
            MaterialKind::Paving
        );
        assert_eq!(
            MaterialKind::from_name("mat_dust2_desert_sand"),
            MaterialKind::Dunesand
        );
        assert_eq!(
            MaterialKind::from_name("mat_dust2_wood_cedar_weathered"),
            MaterialKind::Cedar
        );
        assert_eq!(
            MaterialKind::from_name("mat_dust2_wood_crate"),
            MaterialKind::SoukCrate
        );
        assert_eq!(
            MaterialKind::from_name("mat_dust2_metal_iron_rusted"),
            MaterialKind::RustIron
        );
        assert_eq!(
            MaterialKind::from_name("mat_dust2_sack_burlap"),
            MaterialKind::Burlap
        );
        assert_eq!(
            MaterialKind::from_name("mat_dust2_moorish_tile_blue"),
            MaterialKind::Glaze
        );
        // Mirage's own, by its own infix.
        assert_eq!(
            MaterialKind::from_name("mat_mirage_sandstone_ochre"),
            MaterialKind::Sandstone
        );
        assert_eq!(
            MaterialKind::from_name("mat_mirage_sandstone_light"),
            MaterialKind::Limewash
        );
        assert_eq!(
            MaterialKind::from_name("mat_mirage_moorish_plaster_warm"),
            MaterialKind::Limewash
        );
        assert_eq!(
            MaterialKind::from_name("mat_mirage_sandstone_paving"),
            MaterialKind::Paving
        );
        assert_eq!(
            MaterialKind::from_name("mat_mirage_cedar_wood"),
            MaterialKind::Cedar
        );
        assert_eq!(
            MaterialKind::from_name("mat_mirage_palm_bark"),
            MaterialKind::Cedar
        );
        assert_eq!(
            MaterialKind::from_name("mat_mirage_wood_crate"),
            MaterialKind::SoukCrate
        );
        assert_eq!(
            MaterialKind::from_name("mat_mirage_canopy_indigo"),
            MaterialKind::Burlap
        );
        assert_eq!(
            MaterialKind::from_name("mat_mirage_mosaic_tile_blue"),
            MaterialKind::Glaze
        );
        // Inferno's own.
        assert_eq!(
            MaterialKind::from_name("mat_inferno_cobblestone_street"),
            MaterialKind::Paving
        );
        assert_eq!(
            MaterialKind::from_name("mat_inferno_tuscan_stucco_warm"),
            MaterialKind::Limewash
        );
        assert_eq!(
            MaterialKind::from_name("mat_inferno_tuscan_stucco_ochre"),
            MaterialKind::Sandstone
        );
        assert_eq!(
            MaterialKind::from_name("mat_inferno_limestone_carved"),
            MaterialKind::Sandstone
        );
        assert_eq!(
            MaterialKind::from_name("mat_inferno_wood_chestnut_aged"),
            MaterialKind::Cedar
        );
        assert_eq!(
            MaterialKind::from_name("mat_inferno_wood_crate"),
            MaterialKind::SoukCrate
        );
        assert_eq!(
            MaterialKind::from_name("mat_inferno_sandbag_burlap"),
            MaterialKind::Burlap
        );
        assert!(!MaterialKind::from_name("mat_inferno_italian_cypress_leaves").is_photo());
        assert!(!MaterialKind::from_name("mat_cobblestone_street").is_photo());
        // Nuke's own.
        assert_eq!(
            MaterialKind::from_name("mat_nuke_concrete_wall"),
            MaterialKind::CastConcrete
        );
        assert_eq!(
            MaterialKind::from_name("mat_nuke_concrete_dark"),
            MaterialKind::CastConcrete
        );
        assert_eq!(
            MaterialKind::from_name("mat_nuke_concrete_floor"),
            MaterialKind::SlabConcrete
        );
        assert_eq!(
            MaterialKind::from_name("mat_nuke_container_red"),
            MaterialKind::Corrugated
        );
        assert_eq!(
            MaterialKind::from_name("mat_nuke_steel_industrial"),
            MaterialKind::PaintedMetal
        );
        assert_eq!(
            MaterialKind::from_name("mat_nuke_steel_grate"),
            MaterialKind::TreadPlate
        );
        assert_eq!(
            MaterialKind::from_name("mat_nuke_wood_crate"),
            MaterialKind::SoukCrate
        );
        assert_eq!(
            MaterialKind::from_name("mat_nuke_sandbag"),
            MaterialKind::Burlap
        );
        assert!(!MaterialKind::from_name("mat_nuke_hazard_yellow").is_photo());
        assert!(!MaterialKind::from_name("mat_nuke_coolant_blue").is_photo());
        assert!(!MaterialKind::from_name("mat_concrete_wall").is_photo());
        assert!(!MaterialKind::from_name("mat_container_red").is_photo());
        // Office's, Bank's and Assault's own.
        assert_eq!(
            MaterialKind::from_name("mat_office_carpet_tile"),
            MaterialKind::CarpetTile
        );
        assert_eq!(
            MaterialKind::from_name("mat_office_marble_floor"),
            MaterialKind::PolishedMarble
        );
        assert_eq!(
            MaterialKind::from_name("mat_office_wall_drywall"),
            MaterialKind::WallPlaster
        );
        assert_eq!(
            MaterialKind::from_name("mat_office_ceiling_tile"),
            MaterialKind::CeilingTile
        );
        assert_eq!(
            MaterialKind::from_name("Mat_Bank_Limestone_Facade"),
            MaterialKind::LimestoneBlock
        );
        assert_eq!(
            MaterialKind::from_name("Mat_Facility_Steel_Stainless_Brushed"),
            MaterialKind::BrushedSteel
        );
        assert_eq!(
            MaterialKind::from_name("Mat_Junkflea_Trench_Mud_Dark"),
            MaterialKind::WetMud
        );
        assert_eq!(
            MaterialKind::from_name("mat_office_mahogany"),
            MaterialKind::PolishedWood
        );
        assert_eq!(
            MaterialKind::from_name("Mat_Bank_Marble_White"),
            MaterialKind::PolishedMarble
        );
        assert_eq!(
            MaterialKind::from_name("Mat_Bank_Brick_Commercial_Red"),
            MaterialKind::RedBrick
        );
        assert_eq!(
            MaterialKind::from_name("Mat_Bank_Asphalt_Street"),
            MaterialKind::YardAsphalt
        );
        assert_eq!(
            MaterialKind::from_name("Mat_Assault_Asphalt"),
            MaterialKind::YardAsphalt
        );
        assert_eq!(
            MaterialKind::from_name("Mat_Assault_Office_Floor"),
            MaterialKind::CeramicTile
        );
        assert_eq!(
            MaterialKind::from_name("Mat_Assault_Concrete"),
            MaterialKind::CastConcrete
        );
        assert_eq!(
            MaterialKind::from_name("Mat_Assault_Diamond_Plate"),
            MaterialKind::TreadPlate
        );
        assert!(!MaterialKind::from_name("mat_marble_floor").is_photo());
        assert!(!MaterialKind::from_name("Mat_Marble_White").is_photo());
        assert!(!MaterialKind::from_name("Mat_Office_Floor").is_photo());
        // And its foliage and ironwork keep what they had.
        assert!(!MaterialKind::from_name("mat_mirage_palm_fronds").is_photo());
        assert!(!MaterialKind::from_name("mat_wrought_iron").is_photo());
    }

    #[test]
    fn every_kind_has_a_layer_and_a_tile_scale() {
        for key in [
            "asphalt",
            "marble",
            "concrete",
            "vault_steel",
            "hazard",
            "wood",
            "crate",
            "container",
            "glass",
            "gold",
            "site_a",
            "site_b",
            "masonry",
            "plaster",
            "cobblestone",
            "roof_tile",
            "carpet",
            "brick",
        ] {
            let kind = MaterialKind::from_key(key).unwrap();
            assert!(kind.layer_index() < LAYER_COUNT, "{key}");
            assert!(kind.tile_scale() > 0.0, "{key}");
        }
        assert_eq!(MaterialKind::Brick.tile_scale(), 2.0);
    }

    #[test]
    fn test_material_kind_properties() {
        assert_eq!(MaterialKind::Asphalt.roughness(), 0.88);
        assert_eq!(MaterialKind::VaultSteel.metalness(), 0.88);
        assert_eq!(
            MaterialKind::from_name("street_ground"),
            MaterialKind::Asphalt
        );
        assert_eq!(
            MaterialKind::from_name("warehouse_steel"),
            MaterialKind::VaultSteel
        );
    }
}
