//! The GPU side: one pipeline, two vertex buffers, a depth buffer.
//!
//! `wgpu` rather than a hand-rolled anything, and rather than raw Vulkan: it
//! selects **DX12 or Vulkan on Windows, Vulkan on Linux, Metal on macOS** from one
//! backend, which is the entire cross-platform claim this client makes. Writing to
//! Vulkan directly would mean shipping nothing for macOS, where Vulkan does not
//! exist without a translation layer.
//!
//! The scene is two draws, both from the same pipeline:
//!
//! - **the world**, uploaded once. A map is 13k–113k triangles and never changes,
//!   so it is a static buffer written at load and never touched again. Rebuilding
//!   it per frame would be the single most expensive thing this client does, for
//!   no reason.
//! - **the bodies**, rebuilt each frame. There are at most sixteen of them and
//!   they move every tick, so the buffer is written per frame — but into a
//!   **pre-allocated** buffer, not a fresh allocation, because allocating on the
//!   GPU every frame is how a renderer develops a stutter that profiles as
//!   "driver".
//!
//! What makes this feel different from the browser client is not here — it is in
//! `main.rs`'s use of raw device input and an uncapped present mode. This file
//! just has to not get in the way: no per-frame allocation, no pipeline rebuilds,
//! no readbacks.

use std::sync::Arc;

use bytemuck::{Pod, Zeroable};
use wgpu::util::DeviceExt;
use winit::window::Window;

use crate::camera::Camera;
use crate::geometry::MeshData;
use crate::hud::OverlayVertex;
use crate::settings::Video;

/// One vertex, laid out exactly as the shader declares it.
///
/// `#[repr(C)]` is not decoration: the GPU reads this by byte offset, and Rust's
/// default layout is explicitly allowed to reorder fields. Without it the colours
/// would arrive in the normal's slot on some future compiler version, with no
/// error anywhere.
#[repr(C)]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct Vertex {
    pub position: [f32; 3],
    pub normal: [f32; 3],
    pub color: [f32; 3],
    pub uv: [f32; 2],
    pub material: f32,
    /// Baked ambient occlusion, 1 for none: a map's GLB carries it in
    /// COLOR_0. Its own attribute rather than folded into `color`, because
    /// some layers *mix* the colour with a photograph, which would wash the
    /// darkening out; the shader multiplies it in after the mix, as three does
    /// with a vertex colour.
    pub ao: f32,
    /// Baked bounce light: the irradiance a map's second bounce puts on this
    /// vertex, in `shade()`'s units, as half floats (rgb, w padding). Zero for
    /// everything that is not a map — the operators, the view model, the
    /// procedural worlds — so nothing but the map's own surfaces gathers it.
    /// Decoded from the GLB's COLOR_1 on load (`world3d::read_bounce`).
    pub bounce: [u16; 4],
}

/// No bounce light: half-float zero is all zero bits.
pub const NO_BOUNCE: [u16; 4] = [0; 4];

/// Irradiance as the vertex's half floats.
pub fn pack_bounce(rgb: [f32; 3]) -> [u16; 4] {
    let h = |x: f32| half::f16::from_f32(x).to_bits();
    [h(rgb[0]), h(rgb[1]), h(rgb[2]), 0]
}

/// A vertex of a translucent volume: smoke, fire.
///
/// A separate type from `Vertex` rather than a fourth field on it, because the
/// alpha is only ever needed by this one pass and widening `Vertex` would put
/// four bytes on every one of a map's ~200,000 world vertices to carry a number
/// that is always 1.
#[repr(C)]
#[derive(Copy, Clone, Debug, bytemuck::Pod, bytemuck::Zeroable)]
pub struct VolumeVertex {
    pub position: [f32; 3],
    pub normal: [f32; 3],
    pub color: [f32; 4],
    /// Which shading this vertex wants: `MODE_CLOUD` or `MODE_FLAT`.
    ///
    /// An explicit field rather than an implicit signal — the tempting trick is
    /// a zero normal, since no sphere produces one — because the whole pass is
    /// shared by two things that look nothing alike, and a convention encoded in
    /// the *absence* of data is one nobody finds when it breaks. Four bytes on a
    /// buffer that holds a few thousand vertices is not a cost worth being
    /// clever about.
    pub mode: f32,
}

/// How many bullet tunnels the smoke uniform carries — eight per cloud is what
/// the server sends, and two clouds in one sightline is the case that matters.
pub const MAX_SMOKE_CHANNELS: usize = 16;

/// The bullet tunnels through every smoke this frame, for `fs_volume`.
///
/// A tunnel is carved where **the view ray** passes within its radius of its
/// centre — the same question `grenades.sight_blocked_by` asks of a line of
/// sight — so the hole you can see through is the hole a bot sees through.
#[repr(C)]
#[derive(Copy, Clone, Default, bytemuck::Pod, bytemuck::Zeroable)]
pub struct SmokeUniform {
    /// x: how many of `channels` are live. y: the water clock, seconds wrapped
    /// at `WATER_CLOCK_WRAP` — this pass's only per-frame uniform, and the
    /// water is drawn in it. The rest pads to 16 bytes.
    pub head: [f32; 4],
    /// `[x, height, y, radius]`, render space.
    pub channels: [[f32; 4]; MAX_SMOKE_CHANNELS],
}

/// Volume shading: the noisy interior of a smoke or fire cloud.
pub const MODE_CLOUD: f32 = 0.0;
/// Volume shading: flat colour, for tracers, impacts and blast shells, which are
/// *thin* and would be mottled to nothing by the cloud noise.
pub const MODE_FLAT: f32 = 1.0;
/// Volume shading: the water's surface — waves, fresnel and the map's
/// environment (`water_surface` in `shader.wgsl`).
pub const MODE_WATER: f32 = 2.0;
/// Volume shading base for procedural Counter-Strike surface decals (`3.0..8.0` in `shader.wgsl`).
pub const MODE_DECAL: f32 = 3.0;
/// The water clock wraps here: every wave's frequency divides 8 s, so the
/// surface is the same at 0 and 64 s and the wrap does not show.
pub const WATER_CLOCK_WRAP: f32 = 64.0;

impl VolumeVertex {
    const ATTRS: [wgpu::VertexAttribute; 4] =
        wgpu::vertex_attr_array![0 => Float32x3, 1 => Float32x3, 2 => Float32x4, 3 => Float32];

    fn layout() -> wgpu::VertexBufferLayout<'static> {
        wgpu::VertexBufferLayout {
            array_stride: std::mem::size_of::<VolumeVertex>() as wgpu::BufferAddress,
            step_mode: wgpu::VertexStepMode::Vertex,
            attributes: &Self::ATTRS,
        }
    }
}

/// How many volume vertices the cloud buffer can hold.
///
/// This buffer carries **both** the clouds and the effects, and the budget test
/// below has now moved it twice: 16384 → 32768 when a full team's smokes came to
/// 18,432, then → 65536 when tracers and impacts joined the same pass and a
/// shotgun volley from everyone at once put it past 48,000. Neither number was
/// wrong when it was written; both were wrong the moment something else started
/// sharing the buffer, which is exactly the failure `MAX_BODY_VERTS` had and
/// nobody noticed for a whole rewrite.
///
/// Overflow is reported (see `set_volumes`) rather than quietly dropping a smoke
/// somebody is standing behind.
const MAX_VOLUME_VERTS: usize = 65536;

impl Vertex {
    pub fn new(position: [f32; 3], normal: [f32; 3], color: [f32; 3]) -> Self {
        Self {
            position,
            normal,
            color,
            uv: [0.0, 0.0],
            material: 0.0,
            ao: 1.0,
            bounce: NO_BOUNCE,
        }
    }

    pub fn textured(
        position: [f32; 3],
        normal: [f32; 3],
        color: [f32; 3],
        uv: [f32; 2],
        material: f32,
    ) -> Self {
        Self {
            position,
            normal,
            color,
            uv,
            material,
            ao: 1.0,
            bounce: NO_BOUNCE,
        }
    }

    pub const ATTRS: [wgpu::VertexAttribute; 7] = wgpu::vertex_attr_array![
        0 => Float32x3,
        1 => Float32x3,
        2 => Float32x3,
        3 => Float32x2,
        4 => Float32,
        5 => Float32,
        6 => Float16x4,
    ];

    pub fn layout() -> wgpu::VertexBufferLayout<'static> {
        wgpu::VertexBufferLayout {
            array_stride: std::mem::size_of::<Vertex>() as wgpu::BufferAddress,
            step_mode: wgpu::VertexStepMode::Vertex,
            attributes: &Self::ATTRS,
        }
    }
}

#[repr(C)]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
struct CameraUniform {
    view_proj: [[f32; 4]; 4],
    /// `[fog_density, detail, reveal_height, receives_shadow]` — the quality
    /// level, as the shader reads it. Packed into the camera's own buffer rather
    /// than given a second binding: a uniform buffer's minimum size is 16 bytes,
    /// so a few floats and some padding is exactly what a separate one would
    /// have cost. The last slot was that padding.
    params: [f32; 4],
    /// `[progress, centre_x, centre_y, radius]` for the build-in. See `Reveal`.
    ///
    /// Here, in the *camera's* uniform, for a reason that is the whole design:
    /// the world and the view model share one pipeline and one shader, and
    /// differ only in which camera bind group is bound. Putting the reveal here
    /// means the weapon in your hands is excluded from it by construction — its
    /// own uniform simply carries a finished reveal — rather than by a branch
    /// somebody has to remember to write.
    reveal: [f32; 4],
    /// Whatever takes a vertex of this draw into **world space, for lighting**.
    ///
    /// The identity for the world and the operators, whose vertices are already
    /// there. For the view model it is the camera-to-world matrix, because that
    /// pass's vertices are camera space and the sun, the fill and the shadow map
    /// are all world space — see `Camera::camera_to_world`.
    ///
    /// Deliberately *not* folded into `view_proj`: the two answer different
    /// questions (where does this land on screen, and where is this in the room),
    /// and the view model is the whole reason they are allowed to disagree.
    light_transform: [[f32; 4]; 4],
}

impl CameraUniform {
    fn new(view_proj: glam::Mat4, video: Video, reveal: crate::reveal::Reveal) -> CameraUniform {
        CameraUniform {
            view_proj: view_proj.to_cols_array_2d(),
            params: [
                // Filled per frame from the map's own density — see `render`.
                0.0,
                video.quality.detail(),
                reveal.height(),
                // Everything drawn in world space receives the sun's shadow,
                // unless the player has turned shadows off. The view model opts
                // out either way — see `attached_to`.
                if video.shadows { 1.0 } else { 0.0 },
            ],
            reveal: reveal.uniform(),
            light_transform: glam::Mat4::IDENTITY.to_cols_array_2d(),
        }
    }

    /// The same camera, for a pass whose vertices are **camera space**.
    ///
    /// Two things, and they belong together because they are the same fact about
    /// this pass. `camera_to_world` is what the lighting needs to shade a
    /// camera-space normal against a world-space sun. And the shadow is switched
    /// **off**, matching the browser: three only shadows a mesh with
    /// `receiveShadow` set, and `HorribleAssaultPanel.tsx` sets it on the map's
    /// mesh and on nothing else. Leaving it on here is not merely a difference —
    /// the weapon is a hand's width from the eye, so it crosses a shadow edge as
    /// a hard flicker across the whole model rather than as a shadow moving over
    /// something.
    fn attached_to(mut self, camera_to_world: glam::Mat4) -> CameraUniform {
        self.light_transform = camera_to_world.to_cols_array_2d();
        self.params[3] = 0.0;
        self
    }
}

/// How many body vertices the dynamic buffer can hold.
///
/// **This was 4096, and it was wrong.** The comment justifying that number read
/// "16 players × 6 box faces × 6 vertices = 576, generous room" — arithmetic
/// that was true when a body *was* a box. `bodies.rs` became an articulated
/// operator of some nineteen boxes, one body became **684** vertices, and the
/// cap silently stopped fitting six players. Nothing failed: `set_bodies`
/// truncates, so a full match simply stopped drawing its last players, and a
/// body cut off mid-torso is not a symptom anyone would trace to a buffer size.
///
/// The budget is now asserted from the real builders rather than estimated —
/// see `the_body_buffer_fits_a_full_match`. Sized once at startup so the
/// per-frame path never allocates.
const MAX_BODY_VERTS: usize = 32768;

/// How many view-model vertices the weapon buffer can hold.
///
/// The largest weapon is a couple of hundred triangles of boxes and cylinders,
/// plus a five-sided muzzle flare. Sized once, like the bodies, so the per-frame
/// path never allocates.
const MAX_VIEWMODEL_VERTS: usize = 4096;

/// How many overlay vertices the HUD can hold.
///
/// Shapes plus one quad per glyph (one per *lit pixel* while the bitmap font is
/// drawing, before the OS fonts load). Generous, and two megabytes.
const MAX_OVERLAY_VERTS: usize = 65536;

/// The view model's own near plane. It lives about 1.4 cubes from the eye and a
/// stock can reach half that, so the world's 0.05 is fine — but this pass has
/// its own depth range and no reason to spend it out at 2000.
const VIEWMODEL_NEAR: f32 = 0.02;
const VIEWMODEL_FAR: f32 = 50.0;

pub const DEPTH_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Depth32Float;

/// The scene's colour: **linear light, pre-exposed, unclamped**, in half
/// floats. Everything that draws into the scene (world, volumes, sky, props,
/// characters) targets this; the tone curve is applied once, by the post
/// pass's `display`, on the way to the swapchain. An 8-bit target here would
/// clip every lit floor at 1.0 before the curve could roll it off. The overlay
/// and the post pass's output stay on the surface's own format.
pub const SCENE_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba16Float;

pub struct Renderer {
    surface: wgpu::Surface<'static>,
    device: wgpu::Device,
    queue: wgpu::Queue,
    config: wgpu::SurfaceConfiguration,
    /// Whether this surface can be copied out of, which a replay's export
    /// needs (`enable_capture`). Not every backend offers it.
    can_capture: bool,
    /// Copy the next presented frame back to the CPU.
    capture_wanted: bool,
    /// The last frame copied back, until taken.
    captured: Option<CapturedFrame>,
    pipeline: wgpu::RenderPipeline,
    camera_buffer: wgpu::Buffer,
    camera_bind_group: wgpu::BindGroup,
    world_buffer: wgpu::Buffer,
    world_verts: u32,
    /// The world buffer's cells, and this frame's visible ranges of it nearest
    /// first. See `world_chunks`.
    world_chunks: Vec<crate::world_chunks::Chunk>,
    world_order: Vec<(f32, u32)>,
    world_visible: Vec<u32>,
    /// Per instance: which point lights reach each cell. Slot 0 is every light,
    /// for what is drawn with this pipeline but is not a cell.
    world_masks: Vec<[u32; 2]>,
    world_mask_buffer: wgpu::Buffer,
    body_buffer: wgpu::Buffer,
    body_verts: u32,
    /// Smoke and fire: drawn in the main pass, after everything opaque, with
    /// blending on and depth writes off. See `volume_pipeline`.
    /// The build-in's clock, uploaded with the camera each frame.
    reveal: crate::reveal::Reveal,
    /// The same view projection with the build-in already **finished**.
    ///
    /// Bodies, grenades and hitbox wireframes are drawn with the world's
    /// pipeline and would otherwise rise out of the floor with the map. The
    /// browser reveals only the world material, and `skin.wgsl` declares a
    /// `Camera` without the reveal field at all — so the skinned operators were
    /// already exempt while the box fallback was not, which is two body paths
    /// behaving differently for no reason anyone chose.
    settled_camera_buffer: wgpu::Buffer,
    settled_bind_group: wgpu::BindGroup,
    pip_camera_buffer: wgpu::Buffer,
    pip_camera_bind_group: wgpu::BindGroup,
    volume_pipeline: wgpu::RenderPipeline,
    volume_buffer: wgpu::Buffer,
    volume_verts: u32,
    /// The bullet tunnels through this frame's smokes. See `SmokeUniform`.
    smoke_buffer: wgpu::Buffer,
    smoke_bind_group: wgpu::BindGroup,
    /// The weapon in your hands, in **camera space**. Its own uniform, because
    /// the pass that draws it uses a different projection and an identity view.
    /// The weapon props, and the camera they are drawn through.
    ///
    /// A **third** camera uniform, and it has to be: the prop's vertices are in
    /// its own model space, so its `view_proj` carries the view model's pose
    /// baked in and its `light_transform` carries that pose *and* the way back
    /// out to world space. The box view model's uniform has neither, because its
    /// vertices arrive already posed.
    props: crate::props_gpu::Props,
    /// This frame's prop pose, from `WeaponViewModel::prop_model`.
    prop_model: Option<glam::Mat4>,
    /// The poses of the prop's separately posed parts — the butterfly's
    /// handles — in `PropInfo::parts` order, each already including the body.
    prop_parts: Vec<glam::Mat4>,
    /// One camera uniform per part, body first. See `props_gpu::MAX_PROP_PARTS`.
    prop_camera_buffers: Vec<wgpu::Buffer>,
    prop_bind_groups: Vec<wgpu::BindGroup>,
    /// The hands' camera: the prop pipeline, with the identity as its pose,
    /// because `hands.rs` has already skinned them into camera space.
    hands_camera_buffer: wgpu::Buffer,
    hands_bind_group: wgpu::BindGroup,
    viewmodel_buffer: wgpu::Buffer,
    viewmodel_verts: u32,
    viewmodel_camera_buffer: wgpu::Buffer,
    viewmodel_bind_group: wgpu::BindGroup,
    overlay: crate::overlay_gpu::OverlayGpu,
    pub backend: String,
    pub adapter_name: String,
    /// Kept for one reason: switching vsync re-reads the surface's present
    /// modes, and `get_capabilities` needs the adapter that opened it.
    adapter: wgpu::Adapter,
    /// Kept so the pipelines can be rebuilt when the sample count changes.
    shader: wgpu::ShaderModule,
    camera_layout: wgpu::BindGroupLayout,
    /// The world pipeline's layout, **kept rather than rebuilt**.
    ///
    /// `set_video` used to construct a second one when the sample count changed,
    /// and the second one was wrong: it named `[camera, detail]` where this one
    /// names `[camera, detail, shadow]`. The pass binds the shadow map at group
    /// 2 either way, so the first frame after switching quality bound a group the
    /// pipeline's layout did not have — a wgpu validation error, which is a
    /// **panic**, not a darker picture. Selecting High crashed the client every
    /// time, and so did selecting anything else afterwards.
    ///
    /// A layout is immutable and independent of the multisample state, so there
    /// was never a reason to build a second one. Holding the single definition
    /// here is what makes the two paths unable to disagree again.
    world_layout: wgpu::PipelineLayout,
    /// The translucent-volume pipeline's layout, kept for the same reason.
    volume_layout: wgpu::PipelineLayout,
    detail_bind_group: wgpu::BindGroup,
    detail_bind_group_3d: wgpu::BindGroup,
    shadow: crate::shadow::ShadowMap,
    pbr: crate::textures3d::PbrResources,
    /// The image-based light the world's physical surfaces read, bound in
    /// `pbr`'s group. Its textures are rewritten in place for a new map, so
    /// the group never needs rebuilding for it.
    environment: crate::environment::Environment,
    /// A texture-quality rebuild in flight on a worker thread; swapped into
    /// `pbr` by the first frame after it lands. See `set_video`.
    pbr_pending: Option<std::sync::mpsc::Receiver<(wgpu::BindGroup, wgpu::Texture)>>,
    video: Video,
    /// Where the world is drawn: a texture at `render_scale` of the window, and
    /// multisampled at the quality level's count. The swapchain never sees the
    /// world directly any more — only this, scaled up by the post chain.
    scene: SceneTargets,
    /// Bloom and sharpening, and the stretch into the window that used to be
    /// the blit. See `post.rs`.
    post: crate::post::Post,
    /// The map's light rig, sky, fog and point lights, and the buffer every
    /// camera bind group carries at binding 1. See `atmosphere.rs`.
    lighting: crate::atmosphere::Lighting,
    lights_buffer: wgpu::Buffer,
    /// The sky dome, drawn first into the main pass on a map open to the sky.
    sky_pipeline: wgpu::RenderPipeline,
    /// Kept for the same reason `world_layout` is: the sky draws in the main
    /// pass, so a sample-count change rebuilds it.
    sky_layout: wgpu::PipelineLayout,
    sky_buffer: wgpu::Buffer,
    sky_bind_group: wgpu::BindGroup,
    /// Kept so the shadow can be re-baked when its quality changes; the map and
    /// the sun are otherwise static and it is never re-rendered.
    world_bounds: (glam::Vec3, glam::Vec3),
    pub is_3d: bool,
    /// The skinned operators for Counter-Terrorist and Terrorist teams.
    characters_ct: Option<crate::characters_gpu::Characters>,
    characters_t: Option<crate::characters_gpu::Characters>,
    /// GPU time per frame, where the adapter can measure it. See `gpu_timer.rs`.
    gpu_timer: Option<crate::gpu_timer::GpuTimer>,
    /// What the last presented frame drew. See `FrameCost`.
    last_cost: FrameCost,
    /// `render`'s own CPU time, by phase. See `profile.rs`.
    last_phases: crate::profile::PhaseTimes,
}

/// What one frame asked the GPU to draw: the browser's
/// `renderer.info.render.calls` and `.triangles`, so the two clients' NetGraphs
/// and benches report the same columns.
///
/// Draw calls are the scene's, not the post chain's or the HUD's: a
/// full-screen triangle is not what a culling or batching change moves.
/// Triangles are vertices over three, every stream here being a triangle list.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct FrameCost {
    pub draws: u32,
    pub triangles: u64,
}

/// The offscreen target the world is rendered into.
///
/// It exists for two settings that both need one: **render scale** (draw fewer
/// pixels than the window has) and **MSAA** (draw more samples than the window
/// has). The HUD is deliberately *not* drawn here — it goes onto the swapchain
/// after the blit, at native resolution, because 5×7 text upscaled from 50% is
/// unreadable and the HUD costs nothing to draw at full size.
struct SceneTargets {
    /// What the passes attach to: multisampled when the count is above 1.
    color: wgpu::TextureView,
    /// Where a multisampled pass resolves to. `None` at 1×, where `color` is
    /// already single-sampled and is what the blit samples.
    resolve: Option<wgpu::TextureView>,
    depth: wgpu::TextureView,
    width: u32,
    height: u32,
}

impl SceneTargets {
    /// The view the blit reads: the resolve target when there is one, otherwise
    /// the colour target itself. Sampling a multisampled texture directly is a
    /// different shader binding type — getting this wrong is a validation error,
    /// not a wrong-looking frame.
    fn sampled(&self) -> &wgpu::TextureView {
        self.resolve.as_ref().unwrap_or(&self.color)
    }
}

/// What `Renderer::render_with` lends a caller drawing into its frame.
pub struct ExtraPass<'a> {
    pub device: &'a wgpu::Device,
    pub queue: &'a wgpu::Queue,
    pub encoder: &'a mut wgpu::CommandEncoder,
    /// The window's frame, with everything this renderer draws already on it.
    pub view: &'a wgpu::TextureView,
    pub size: (u32, u32),
}

/// One presented frame, read back: what a replay export hands the encoder.
pub struct CapturedFrame {
    pub width: u32,
    pub height: u32,
    /// Blue first, as most swapchains are; otherwise red first.
    pub bgra: bool,
    /// Tightly packed rows, `width * height * 4` bytes, sRGB-encoded as shown.
    pub pixels: Vec<u8>,
}

impl Renderer {
    /// The device and queue, for passes built to draw into `render_with`.
    pub fn device(&self) -> &wgpu::Device {
        &self.device
    }

    pub fn queue(&self) -> &wgpu::Queue {
        &self.queue
    }

    /// The window's pixel format.
    pub fn format(&self) -> wgpu::TextureFormat {
        self.config.format
    }

    /// Make every frame copyable, for an export. Reconfigures the surface,
    /// so it is asked for once, when an export starts, rather than paying for
    /// a copyable swapchain in every match. `false` when the surface cannot.
    pub fn enable_capture(&mut self) -> bool {
        if !self.can_capture {
            return false;
        }
        if !self.config.usage.contains(wgpu::TextureUsages::COPY_SRC) {
            self.config.usage |= wgpu::TextureUsages::COPY_SRC;
            self.reconfigure();
        }
        true
    }

    /// Read the next presented frame back; `take_capture` then has it.
    pub fn capture_next(&mut self) {
        self.capture_wanted = self.config.usage.contains(wgpu::TextureUsages::COPY_SRC);
    }

    pub fn take_capture(&mut self) -> Option<CapturedFrame> {
        self.captured.take()
    }

    /// Stand the device up and upload the world.
    ///
    /// Async because `wgpu`'s adapter and device requests are; the caller blocks
    /// on it once at startup with `pollster`. Bringing a whole async runtime in
    /// for two awaits that happen once would be the tail wagging the dog.
    pub async fn new(
        window: Arc<Window>,
        mesh: &MeshData,
        video: Video,
        lighting: crate::atmosphere::Lighting,
        gpu: &crate::gpu::GpuChoice,
    ) -> Result<Renderer, String> {
        let size = window.inner_size();
        // `new_without_display_handle` rather than a `Default`, which wgpu 30
        // does not provide: the display handle is only required on GLES/Wayland,
        // and the surface is created from the window itself below. The backends
        // are the player's choice — see `gpu.rs`.
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
            backends: gpu.backend.backends(),
            ..wgpu::InstanceDescriptor::new_without_display_handle()
        });
        let surface = instance
            .create_surface(window.clone())
            .map_err(|e| format!("no drawing surface: {e}"))?;

        let adapter = crate::gpu::pick_adapter(&instance, &surface, gpu).await?;

        let info = adapter.get_info();
        crate::gpu::set_running(crate::gpu::AdapterEntry {
            name: info.name.clone(),
            backend: format!("{:?}", info.backend),
            kind: format!("{:?}", info.device_type),
            vendor: info.vendor,
            device: info.device,
        });
        // The one optional feature, requested **only where the adapter offers
        // it**: it is what unlocks 2× and 8× MSAA, and asking for a feature an
        // adapter lacks is a refusal to start rather than a lower setting.
        // Everything else stays at nothing exotic — asking for more than the
        // scene uses is how a client refuses to start on a perfectly capable
        // integrated GPU.
        let adapter_specific = adapter
            .features()
            .contains(wgpu::Features::TEXTURE_ADAPTER_SPECIFIC_FORMAT_FEATURES);
        let required_features = if adapter_specific {
            wgpu::Features::TEXTURE_ADAPTER_SPECIFIC_FORMAT_FEATURES
        } else {
            wgpu::Features::empty()
        } | crate::gpu_timer::GpuTimer::features(&adapter);
        let (device, queue) = adapter
            .request_device(&wgpu::DeviceDescriptor {
                label: Some("hassault"),
                required_features,
                required_limits: wgpu::Limits::downlevel_defaults()
                    .using_resolution(adapter.limits()),
                ..Default::default()
            })
            .await
            .map_err(|e| format!("could not open the GPU: {e}"))?;

        let caps = surface.get_capabilities(&adapter);
        // Prefer an sRGB target: the mesher's colours are computed in sRGB-ish
        // space, and presenting them to a linear target washes the whole map out.
        let format = caps
            .formats
            .iter()
            .copied()
            .find(|f| f.is_srgb())
            .unwrap_or(caps.formats[0]);
        // Before anything asks `Video::samples()`: every pipeline and target
        // below is built at the count this snaps to.
        crate::gpu::set_sample_counts(crate::gpu::supported_sample_counts(
            &adapter,
            adapter_specific,
            &[format, SCENE_FORMAT, DEPTH_FORMAT],
        ));

        let can_capture = caps.usages.contains(wgpu::TextureUsages::COPY_SRC);
        let config = wgpu::SurfaceConfiguration {
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            format,
            // Let the driver decide: the scene is HDR only up to the post pass,
            // which tone maps it into an ordinary sRGB picture.
            color_space: wgpu::SurfaceColorSpace::Auto,
            width: size.width.max(1),
            height: size.height.max(1),
            // **The latency decision, and the point of a native client.**
            // `Immediate` presents without waiting for vblank: it tears, and it
            // is the lowest-latency mode there is. `Mailbox` is the tear-free
            // fallback that still does not block. `Fifo` (vsync) is last because
            // it adds up to a frame of input lag, which is exactly what this
            // client exists to avoid — but it is always supported, so it is the
            // guaranteed floor.
            present_mode: pick_present_mode(&caps.present_modes, video.vsync),
            alpha_mode: caps.alpha_modes[0],
            view_formats: vec![],
            // One frame in flight by default. Two is the right answer for
            // throughput and the wrong one here: every queued frame is a frame
            // of input latency, and latency is the reason this client exists.
            // The Advanced Video page offers 2 and 3 for a GPU close to its
            // limit, where smoother pacing is worth the frame.
            desired_maximum_frame_latency: video.frame_latency.clamp(1, 3),
        };
        surface.configure(&device, &config);

        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("hassault-shader"),
            source: wgpu::ShaderSource::Wgsl(
                // Concatenated rather than imported: WGSL has no include, and the
                // lighting has to be one copy shared with the other shader.
                concat!(
                    include_str!("lighting.wgsl.inc"),
                    include_str!("shader.wgsl")
                )
                .into(),
            ),
        });

        let camera_buffer = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("camera"),
            contents: bytemuck::cast_slice(&[CameraUniform::new(
                glam::Mat4::IDENTITY,
                video,
                crate::reveal::Reveal::done(),
            )]),
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
        });

        // Group 0 is the camera **and the map's lights** — the one layout every
        // shading pipeline here shares. See `atmosphere::camera_layout`.
        let camera_layout = crate::atmosphere::camera_layout(&device);
        let lights_buffer = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("lights"),
            contents: bytemuck::cast_slice(&[lighting.uniform(
                glam::Vec3::ZERO,
                video.map_lights as usize,
                video.brightness,
            )]),
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
        });

        let camera_bind_group = crate::atmosphere::camera_bind_group(
            &device,
            &camera_layout,
            &camera_buffer,
            &lights_buffer,
            "camera-bind-group",
        );

        // The surface grain. Generated, uploaded once, and never touched again:
        // it is the same tile for every map, because it is a *material* rather
        // than a map's artwork. Built before the pipeline layout, which needs it.
        let detail_layout = crate::detail::bind_group_layout(&device);
        let detail_bind_group = crate::detail::bind_group(&device, &queue, &detail_layout);
        let detail_bind_group_3d = crate::detail::bind_group_3d(&device, &queue, &detail_layout);

        let mut vertices = mesh_vertices(mesh);
        let world_chunks = crate::world_chunks::partition(&mut vertices, crate::world_chunks::CELL);
        let world_mask_buffer = mask_buffer(&device, world_chunks.len());
        let world_buffer = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("world"),
            contents: bytemuck::cast_slice(&vertices),
            usage: wgpu::BufferUsages::VERTEX,
        });

        // Rendered here, once, from the map that was just uploaded. The sun and
        // the geometry are both static, so this never has to happen again — see
        // `shadow.rs`.
        let world_bounds = crate::shadow::bounds_of(&vertices);
        let shadow = crate::shadow::ShadowMap::new(
            &device,
            &queue,
            &world_buffer,
            vertices.len() as u32,
            world_bounds,
            lighting.atmosphere.sun_direction(),
            video.shadow_level.quality(),
        );

        // The modelled map's sky and ground, prefiltered for every roughness
        // (`environment.rs`); rebuilt by `set_lighting` when a map's differ.
        let environment =
            crate::environment::Environment::new(&device, &queue, &lighting.atmosphere);
        let pbr = crate::textures3d::PbrResources::with_quality(
            &device,
            &queue,
            video.textures.size(),
            video.anisotropy,
            &crate::textures3d::EnvironmentViews::of(&environment),
        );

        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("hassault-layout"),
            // wgpu 30 takes optional slots, so an unused group can be a hole
            // rather than forcing every layout to be contiguous.
            bind_group_layouts: &[
                Some(&camera_layout),
                Some(&detail_layout),
                Some(&shadow.layout),
                Some(&pbr.layout),
            ],
            immediate_size: 0,
        });

        let pipeline = world_pipeline(
            &device,
            &pipeline_layout,
            &shader,
            SCENE_FORMAT,
            video.samples(),
        );
        let world_layout = pipeline_layout;

        let body_buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("bodies"),
            size: (MAX_BODY_VERTS * std::mem::size_of::<Vertex>()) as wgpu::BufferAddress,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let volume_buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("volumes"),
            size: (MAX_VOLUME_VERTS * std::mem::size_of::<VolumeVertex>()) as wgpu::BufferAddress,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        // Its own layout, carrying only the camera: this shader reads neither
        // the detail texture nor the shadow map, and a pipeline layout that
        // declared them would oblige every caller to keep those groups bound
        // for a pass that never looks at them.
        // Plus, at group 3, the bullet tunnels through the smokes this frame
        // (`SmokeUniform`). Group 3 rather than 1 so its slot can never be
        // mistaken for the world pass's detail texture, which shares the shader.
        let smoke_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("smoke-layout"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });
        let smoke_buffer = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("smoke"),
            contents: bytemuck::cast_slice(&[SmokeUniform::default()]),
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
        });
        let smoke_bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("smoke-bind-group"),
            layout: &smoke_layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: smoke_buffer.as_entire_binding(),
            }],
        });
        let volume_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("volume-layout"),
            bind_group_layouts: &[Some(&camera_layout), None, None, Some(&smoke_layout)],
            immediate_size: 0,
        });
        let volume_pipeline = volume_pipeline(
            &device,
            &volume_layout,
            &shader,
            SCENE_FORMAT,
            video.samples(),
        );

        let viewmodel_buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("viewmodel"),
            size: (MAX_VIEWMODEL_VERTS * std::mem::size_of::<Vertex>()) as wgpu::BufferAddress,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let settled_camera_buffer = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("settled-camera"),
            contents: bytemuck::cast_slice(&[CameraUniform::new(
                glam::Mat4::IDENTITY,
                video,
                crate::reveal::Reveal::done(),
            )]),
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
        });
        let settled_bind_group = crate::atmosphere::camera_bind_group(
            &device,
            &camera_layout,
            &settled_camera_buffer,
            &lights_buffer,
            "settled-bind-group",
        );

        let pip_camera_buffer = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("pip-camera"),
            contents: bytemuck::cast_slice(&[CameraUniform::new(
                glam::Mat4::IDENTITY,
                video,
                crate::reveal::Reveal::done(),
            )]),
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
        });
        let pip_camera_bind_group = crate::atmosphere::camera_bind_group(
            &device,
            &camera_layout,
            &pip_camera_buffer,
            &lights_buffer,
            "pip-bind-group",
        );

        let viewmodel_camera_buffer =
            device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("viewmodel-camera"),
                contents: bytemuck::cast_slice(&[CameraUniform::new(
                    glam::Mat4::IDENTITY,
                    video,
                    crate::reveal::Reveal::done(),
                )]),
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            });

        let viewmodel_bind_group = crate::atmosphere::camera_bind_group(
            &device,
            &camera_layout,
            &viewmodel_camera_buffer,
            &lights_buffer,
            "viewmodel-bind-group",
        );

        let identity_camera = |label: &str| {
            device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some(label),
                contents: bytemuck::cast_slice(&[CameraUniform::new(
                    glam::Mat4::IDENTITY,
                    video,
                    crate::reveal::Reveal::done(),
                )]),
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            })
        };
        let prop_camera_buffers: Vec<wgpu::Buffer> = (0..crate::props_gpu::MAX_PROP_PARTS)
            .map(|_| identity_camera("prop-camera"))
            .collect();
        let prop_bind_groups: Vec<wgpu::BindGroup> = prop_camera_buffers
            .iter()
            .map(|buffer| {
                crate::atmosphere::camera_bind_group(
                    &device,
                    &camera_layout,
                    buffer,
                    &lights_buffer,
                    "prop-bind-group",
                )
            })
            .collect();
        let hands_camera_buffer = identity_camera("hands-camera");
        let hands_bind_group = crate::atmosphere::camera_bind_group(
            &device,
            &camera_layout,
            &hands_camera_buffer,
            &lights_buffer,
            "hands-bind-group",
        );
        let props =
            crate::props_gpu::Props::new(&device, &camera_layout, SCENE_FORMAT, video.samples());

        // The HUD: shapes and glyphs in one stream, one atlas, one draw.
        let overlay = crate::overlay_gpu::OverlayGpu::new(&device, format, MAX_OVERLAY_VERTS);

        let scene = create_scene(&device, &config, video.render_scale, video.samples());

        // The stretch into the window, with bloom, the curve, FXAA and
        // sharpening on the way.
        let mut post = crate::post::Post::new(&device, format);
        post.resize(&device, scene.sampled(), scene.width, scene.height);
        post.set(&device, &queue, video.bloom, video.sharpen, video.fxaa);

        // The sky: its own tiny uniform (the inverse view projection) at binding
        // 0 and the lights at binding 1, so it can use the camera layout as it is.
        let sky_buffer = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("sky-camera"),
            contents: bytemuck::cast_slice(&[glam::Mat4::IDENTITY.to_cols_array_2d()]),
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
        });
        let sky_bind_group = crate::atmosphere::camera_bind_group(
            &device,
            &camera_layout,
            &sky_buffer,
            &lights_buffer,
            "sky-bind-group",
        );
        let sky_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("sky-layout"),
            bind_group_layouts: &[Some(&camera_layout)],
            immediate_size: 0,
        });
        let sky_pipeline =
            sky_pipeline(&device, &sky_layout, &shader, SCENE_FORMAT, video.samples());

        let gpu_timer = crate::gpu_timer::GpuTimer::new(&device, &queue);
        Ok(Renderer {
            surface,
            device,
            queue,
            config,
            can_capture,
            capture_wanted: false,
            captured: None,
            pipeline,
            camera_buffer,
            camera_bind_group,
            world_buffer,
            world_verts: vertices.len() as u32,
            world_chunks,
            world_order: Vec::new(),
            world_visible: Vec::new(),
            world_masks: Vec::new(),
            world_mask_buffer,
            body_buffer,
            body_verts: 0,
            reveal: crate::reveal::Reveal::done(),
            settled_camera_buffer,
            settled_bind_group,
            pip_camera_buffer,
            pip_camera_bind_group,
            volume_pipeline,
            volume_buffer,
            volume_verts: 0,
            smoke_buffer,
            smoke_bind_group,
            props,
            prop_model: None,
            prop_parts: Vec::new(),
            prop_camera_buffers,
            prop_bind_groups,
            hands_camera_buffer,
            hands_bind_group,
            viewmodel_buffer,
            viewmodel_verts: 0,
            viewmodel_camera_buffer,
            viewmodel_bind_group,
            overlay,
            backend: format!("{:?}", info.backend),
            adapter_name: info.name.clone(),
            adapter,
            shader,
            camera_layout,
            world_layout,
            volume_layout,
            detail_bind_group,
            detail_bind_group_3d,
            shadow,
            pbr,
            environment,
            pbr_pending: None,
            video,
            scene,
            post,
            lighting,
            lights_buffer,
            sky_pipeline,
            sky_layout,
            sky_buffer,
            sky_bind_group,
            world_bounds,
            is_3d: false,
            characters_ct: None,
            characters_t: None,
            gpu_timer,
            last_cost: FrameCost::default(),
            last_phases: crate::profile::PhaseTimes::default(),
        })
    }

    /// What the last presented frame drew.
    pub fn last_cost(&self) -> FrameCost {
        self.last_cost
    }

    /// Where the last `render` call spent its CPU time: uniform writes as
    /// `Upload`, then `Acquire`, `Encode`, `Submit` and `Present`.
    pub fn last_phases(&self) -> crate::profile::PhaseTimes {
        self.last_phases
    }

    /// GPU frame times that have finished since the last call, in milliseconds.
    /// Empty where the adapter cannot measure them; never blocks.
    pub fn gpu_times(&mut self, on_result: impl FnMut(f64)) {
        if let Some(timer) = self.gpu_timer.as_mut() {
            timer.poll(&self.device, on_result);
        }
    }

    /// Whether `gpu_times` can ever say anything.
    pub fn gpu_timed(&self) -> bool {
        self.gpu_timer.is_some()
    }

    /// Upload the operator's geometry, textures and materials (fallback / single-team).
    ///
    /// Separate from `new` so the asset is **parsed once**: the CPU side needs
    /// the same `Operator` to pose from, and having the renderer load its own
    /// copy would mean two parses of an 8 MB file and two decodes of fourteen
    /// textures, one of each thrown away.
    pub fn install_characters(&mut self, operator: &crate::character::Operator) {
        self.characters_ct = Some(crate::characters_gpu::Characters::new(
            &self.device,
            &self.queue,
            operator,
            &self.camera_layout,
            &self.shadow.layout,
            SCENE_FORMAT,
            self.video.samples(),
        ));
    }

    /// Upload both Counter-Terrorist and Terrorist operators' geometry, textures and materials.
    pub fn install_dual_operators(
        &mut self,
        op_ct: &crate::character::Operator,
        op_t: &crate::character::Operator,
    ) {
        self.characters_ct = Some(crate::characters_gpu::Characters::new(
            &self.device,
            &self.queue,
            op_ct,
            &self.camera_layout,
            &self.shadow.layout,
            SCENE_FORMAT,
            self.video.samples(),
        ));
        self.characters_t = Some(crate::characters_gpu::Characters::new(
            &self.device,
            &self.queue,
            op_t,
            &self.camera_layout,
            &self.shadow.layout,
            SCENE_FORMAT,
            self.video.samples(),
        ));
    }

    /// Whether the skinned operator is available this run.
    ///
    /// The caller uses it to decide whether to also build the old box bodies —
    /// drawing both would put two overlapping characters on every player.
    pub fn has_characters(&self) -> bool {
        self.characters_ct.is_some() || self.characters_t.is_some()
    }

    /// Upload this frame's operator poses, partitioning into CT and T teams.
    pub fn set_characters(&mut self, poses: &[crate::animator::ActorPose]) {
        if self.characters_ct.is_some() && self.characters_t.is_some() {
            let mut ct_poses = Vec::with_capacity(poses.len());
            let mut t_poses = Vec::with_capacity(poses.len());
            for p in poses {
                if p.team == 1 {
                    t_poses.push(p.clone());
                } else {
                    ct_poses.push(p.clone());
                }
            }
            if let Some(ct) = self.characters_ct.as_mut() {
                ct.prepare(&self.queue, &ct_poses);
            }
            if let Some(t) = self.characters_t.as_mut() {
                t.prepare(&self.queue, &t_poses);
            }
        } else if let Some(characters) = self.characters_ct.as_mut() {
            characters.prepare(&self.queue, poses);
        }
    }

    pub fn resize(&mut self, width: u32, height: u32) {
        if width == 0 || height == 0 {
            // A minimised window reports zero. Configuring a zero-sized surface
            // is a validation error, and the frame we would skip is one nobody
            // can see anyway.
            return;
        }
        self.config.width = width;
        self.config.height = height;
        self.surface.configure(&self.device, &self.config);
        // The scene is sized *from* the surface, so it has to be rebuilt with
        // it — a stale attachment is a validation error on the next pass.
        self.rebuild_scene();
    }

    pub fn size(&self) -> (u32, u32) {
        (self.config.width, self.config.height)
    }

    /// Replace the body geometry for this frame.
    /// Replace the world mesh, and re-bake the shadow it casts.
    ///
    /// The map designer is the only caller. Everywhere else the world is uploaded
    /// once at startup and never touched again, because a map does not change
    /// during a match — which is exactly why the **shadow has to be re-baked
    /// here**. It is rendered once from a static sun onto static geometry, so a
    /// rebuilt world with the old shadow map would light the new walls with the
    /// old ones' shadows: a room you just carved would sit in the dark of the
    /// rock that used to be there, and nothing would say why.
    pub fn set_world(&mut self, mesh: &MeshData) {
        let mut vertices = mesh_vertices(mesh);
        self.world_chunks =
            crate::world_chunks::partition(&mut vertices, crate::world_chunks::CELL);
        self.world_mask_buffer = mask_buffer(&self.device, self.world_chunks.len());
        self.world_buffer = self
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("world"),
                contents: bytemuck::cast_slice(&vertices),
                usage: wgpu::BufferUsages::VERTEX,
            });
        self.world_verts = vertices.len() as u32;
        self.world_bounds = crate::shadow::bounds_of(&vertices);
        self.rebake_shadow();
    }

    /// Render the sun's shadow map again, from the map's own sun, at the
    /// current shadow quality. Only a new world or a new quality needs it.
    fn rebake_shadow(&mut self) {
        self.shadow = crate::shadow::ShadowMap::new(
            &self.device,
            &self.queue,
            &self.world_buffer,
            self.world_verts,
            self.world_bounds,
            self.lighting.atmosphere.sun_direction(),
            self.video.shadow_level.quality(),
        );
    }

    /// The map's rig and lights. Everything they feed is uniform data except the
    /// shadow, which is cast from the sun and so is re-baked here.
    pub fn set_lighting(&mut self, lighting: crate::atmosphere::Lighting) {
        let sun_moved = lighting.atmosphere.sun_dir != self.lighting.atmosphere.sun_dir;
        self.environment.update(&self.queue, &lighting.atmosphere);
        self.lighting = lighting;
        if sun_moved {
            self.rebake_shadow();
        }
    }

    pub fn set_bodies(&mut self, vertices: &[Vertex]) {
        if vertices.len() > MAX_BODY_VERTS {
            // Truncation is still the behaviour — a frame that reallocated would
            // stutter — but it is no longer silent. This exact overflow went
            // unnoticed through a whole rewrite of `bodies.rs` because the only
            // symptom was a player not being there.
            crate::divergence::note_overflow("bodies", vertices.len(), MAX_BODY_VERTS);
        }
        let count = vertices.len().min(MAX_BODY_VERTS);
        self.body_verts = count as u32;
        if count > 0 {
            self.queue.write_buffer(
                &self.body_buffer,
                0,
                bytemuck::cast_slice(&vertices[..count]),
            );
        }
    }

    pub fn set_is_3d(&mut self, is_3d: bool) {
        self.is_3d = is_3d;
    }

    /// Set the build-in's state for this frame. See `reveal.rs`.
    pub fn set_reveal(&mut self, reveal: crate::reveal::Reveal) {
        self.reveal = reveal;
    }

    /// This frame's bullet tunnels through smoke: `[x, height, y, radius]` in
    /// render space, the radius already scaled by how much of its life is left.
    /// More than `MAX_SMOKE_CHANNELS` keeps the first ones. `elapsed` is the
    /// frame clock, for the water's waves.
    pub fn set_smoke_channels(&mut self, channels: &[[f32; 4]], elapsed: f32) {
        let mut u = SmokeUniform::default();
        let n = channels.len().min(MAX_SMOKE_CHANNELS);
        u.head[0] = n as f32;
        u.head[1] = elapsed.rem_euclid(WATER_CLOCK_WRAP);
        u.channels[..n].copy_from_slice(&channels[..n]);
        self.queue
            .write_buffer(&self.smoke_buffer, 0, bytemuck::cast_slice(&[u]));
    }

    /// Replace this frame's translucent volumes.
    pub fn set_volumes(&mut self, vertices: &[VolumeVertex]) {
        if vertices.len() > MAX_VOLUME_VERTS {
            crate::divergence::note_overflow("volumes", vertices.len(), MAX_VOLUME_VERTS);
        }
        let count = vertices.len().min(MAX_VOLUME_VERTS);
        self.volume_verts = count as u32;
        if count > 0 {
            self.queue.write_buffer(
                &self.volume_buffer,
                0,
                bytemuck::cast_slice(&vertices[..count]),
            );
        }
    }

    /// Upload a parsed weapon prop into the cache. It is drawn once `use_prop`
    /// picks it, which is a different event: props are preloaded off the frame
    /// thread and land in whatever order they finish parsing.
    pub fn set_prop(&mut self, weapon: &str, prop: &crate::prop::Prop) {
        self.props.set(&self.device, &self.queue, weapon, prop);
    }

    /// Draw this weapon's uploaded prop, reporting its bounds for the fit.
    /// `None` when it has not been uploaded — the boxes stay.
    pub fn use_prop(&mut self, weapon: &str) -> Option<crate::props_gpu::PropInfo> {
        self.props.select(weapon)
    }

    /// Tint an uploaded prop with a skin (`viewmodel::prop_tint`).
    pub fn tint_prop(&mut self, weapon: &str, tint: [f32; 3]) {
        self.props.tint(&self.queue, weapon, tint);
    }

    /// Go back to the box model.
    pub fn clear_prop(&mut self) {
        self.props.clear();
    }

    /// Where the resident prop is drawn, in the view model's own space.
    ///
    /// `None` leaves the prop pass drawing nothing, which is what the boxes
    /// being the fallback means in practice.
    pub fn set_prop_model(&mut self, model: Option<glam::Mat4>) {
        self.prop_model = model;
    }

    /// The poses of the prop's separate parts, in `PropInfo::parts` order.
    pub fn set_prop_parts(&mut self, parts: &[glam::Mat4]) {
        self.prop_parts.clear();
        self.prop_parts.extend_from_slice(parts);
    }

    /// Whether the hands' materials are on the GPU yet.
    pub fn has_hands(&self) -> bool {
        self.props.has_hands()
    }

    /// Upload the hands' mesh and materials. Once.
    pub fn set_hands(&mut self, asset: &crate::hands::HandsAsset) {
        self.props.set_hands(
            &self.device,
            &self.queue,
            asset.materials(),
            asset.textures(),
            asset.primitives(),
            asset.vertices(),
            asset.bone_count(),
        );
    }

    /// This frame's arms as bone matrices (`hands::Arms::pose`); `arms` 0
    /// hides them.
    pub fn write_hand_bones(&mut self, bones: &[glam::Mat4], arms: usize) {
        if arms == 0 {
            self.props.hide_hands();
        } else {
            self.props.write_hand_bones(&self.queue, bones, arms);
        }
    }

    /// Already in camera space: `viewmodel.rs` applies the pivot's transform on
    /// the CPU, which is a few hundred matrix multiplies and saves a per-object
    /// uniform this renderer has no other use for.
    pub fn set_viewmodel(&mut self, vertices: &[Vertex]) {
        if vertices.len() > MAX_VIEWMODEL_VERTS {
            crate::divergence::note_overflow("viewmodel", vertices.len(), MAX_VIEWMODEL_VERTS);
        }
        let count = vertices.len().min(MAX_VIEWMODEL_VERTS);
        self.viewmodel_verts = count as u32;
        if count > 0 {
            self.queue.write_buffer(
                &self.viewmodel_buffer,
                0,
                bytemuck::cast_slice(&vertices[..count]),
            );
        }
    }

    /// Replace the HUD geometry for this frame.
    pub fn set_overlay(&mut self, vertices: &[OverlayVertex]) {
        self.overlay.set_vertices(&self.queue, vertices);
    }

    /// New glyph rows for the HUD's text atlas.
    pub fn upload_hud_atlas(&mut self, upload: &crate::text_kit::AtlasUpload) {
        self.overlay.upload_atlas(&self.queue, upload);
    }

    /// Swap in a texture-quality rebuild if its worker has finished. A worker
    /// that died (a panic in generation) leaves the old textures in place,
    /// which is a stale setting rather than a black map.
    fn take_rebuilt_textures(&mut self) {
        let Some(rx) = &self.pbr_pending else { return };
        match rx.try_recv() {
            Ok((bind_group, texture)) => {
                self.pbr.bind_group = bind_group;
                self.pbr._pbr_texture = texture;
                self.pbr_pending = None;
            }
            Err(std::sync::mpsc::TryRecvError::Empty) => {}
            Err(std::sync::mpsc::TryRecvError::Disconnected) => self.pbr_pending = None,
        }
    }

    /// Draw one frame.
    ///
    /// `Ok(false)` means the surface needs reconfiguring before the next attempt
    /// — routine on a resize or a monitor change, and **not** an error worth
    /// stopping for. wgpu 30 reports this as an enum from `get_current_texture`
    /// rather than as an error type, which is the more honest shape: "the frame
    /// did not happen" is not the same event as "the GPU is gone".
    pub fn render(&mut self, camera: &Camera) -> Result<bool, String> {
        self.render_inner(camera, None, &mut |_| {})
    }

    pub fn render_with_pip(
        &mut self,
        camera: &Camera,
        pip: Option<(&Camera, [f32; 4])>,
    ) -> Result<bool, String> {
        self.render_inner(camera, pip, &mut |_| {})
    }

    /// `render`, then `extra` drawing into the same finished frame — after the
    /// post chain and the HUD, before it is presented. The main menu draws
    /// over a live map this way (`front_gpu.rs`): its own passes, on this
    /// device, into this frame, with no second surface on the window.
    pub fn render_with(
        &mut self,
        camera: &Camera,
        extra: &mut dyn FnMut(ExtraPass<'_>),
    ) -> Result<bool, String> {
        self.render_inner(camera, None, extra)
    }

    fn render_inner(
        &mut self,
        camera: &Camera,
        pip: Option<(&Camera, [f32; 4])>,
        extra: &mut dyn FnMut(ExtraPass<'_>),
    ) -> Result<bool, String> {
        use crate::profile::{Laps, Phase};
        let mut laps = Laps::new();
        self.take_rebuilt_textures();
        let vp = camera.view_projection(self.config.width, self.config.height);
        // The map's own density, thickened at the lower quality levels. 3D maps
        // used to get none at all; they now get the thin haze their atmosphere
        // asks for, which is what the browser has always drawn.
        let fog = self.lighting.atmosphere.fog_density;
        // Every point light, the rig and the eye, for every pass this frame.
        let eye = camera.eye();
        crate::world_chunks::visible(
            &self.world_chunks,
            vp,
            eye,
            &mut self.world_order,
            &mut self.world_visible,
        );
        let lights = self.lighting.uniform(
            eye,
            if self.video.quality.detail() < 1.0 {
                0
            } else {
                self.video.map_lights as usize
            },
            self.video.brightness,
        );
        self.queue
            .write_buffer(&self.lights_buffer, 0, bytemuck::cast_slice(&[lights]));
        // Which of those lights each visible cell can be reached by.
        let used = lights.eye[3] as usize;
        crate::world_chunks::light_masks(
            &self.world_chunks,
            &self.world_visible,
            lights.point[..used].iter().map(|l| {
                let [x, y, z, range] = l.position_range;
                (glam::Vec3::new(x, y, z), range)
            }),
            &mut self.world_masks,
        );
        self.queue.write_buffer(
            &self.world_mask_buffer,
            0,
            bytemuck::cast_slice(&self.world_masks),
        );
        let draw_sky = self.is_3d && self.video.sky;
        if draw_sky {
            self.queue.write_buffer(
                &self.sky_buffer,
                0,
                bytemuck::cast_slice(&[vp.inverse().to_cols_array_2d()]),
            );
        }
        let mut u_main = CameraUniform::new(vp, self.video, self.reveal);
        u_main.params[0] = fog;
        self.queue
            .write_buffer(&self.camera_buffer, 0, bytemuck::cast_slice(&[u_main]));
        if let Some((pip_cam, [_, _, pw, ph])) = pip {
            let pip_vp = pip_cam.view_projection(pw.max(1.0) as u32, ph.max(1.0) as u32);
            let mut u_pip = CameraUniform::new(pip_vp, self.video, crate::reveal::Reveal::done());
            u_pip.params[0] = fog;
            self.queue
                .write_buffer(&self.pip_camera_buffer, 0, bytemuck::cast_slice(&[u_pip]));
        }

        // The same camera, with the build-in already over. See
        // `settled_bind_group`.
        let mut u_settled = CameraUniform::new(vp, self.video, crate::reveal::Reveal::done());
        u_settled.params[0] = fog;
        self.queue.write_buffer(
            &self.settled_camera_buffer,
            0,
            bytemuck::cast_slice(&[u_settled]),
        );

        // The view model's projection, rebuilt with the window: its view matrix
        // is the identity, because its vertices *are* camera space. That is the
        // whole of "parented to the camera" without a scene graph to do it — and
        // `attached_to` is the other half of that bargain, handing the shader the
        // way back out to world space so the lighting still knows where the eye
        // is standing.
        self.queue.write_buffer(
            &self.viewmodel_camera_buffer,
            0,
            bytemuck::cast_slice(&[CameraUniform::new(
                viewmodel_projection(camera.fov, self.config.width, self.config.height),
                self.video,
                // Always finished: the weapon in your hands does not rise out of
                // the floor with the map. This is the whole reason the reveal
                // lives in the camera's uniform rather than in one of its own.
                crate::reveal::Reveal::done(),
            )
            .attached_to(camera.camera_to_world())]),
        );

        // The prop's camera. Its vertices are in the model's own space, so the
        // view model's pose is folded into **both** matrices: into `view_proj`
        // to place it on screen, and into `light_transform` so a model-space
        // normal reaches world space through the same pose. Feeding the second
        // one without the pose gives a weapon whose shading ignores every kick,
        // bob and sway the first one applies — lit as though it never moved.
        let pose = self.prop_model.unwrap_or(glam::Mat4::IDENTITY);
        let projection = viewmodel_projection(camera.fov, self.config.width, self.config.height);
        // Part 0 is the body; each later part is posed by its own matrix, and
        // a part with none this frame rides the body.
        for (i, buffer) in self.prop_camera_buffers.iter().enumerate() {
            let part = if i == 0 {
                pose
            } else {
                self.prop_parts.get(i - 1).copied().unwrap_or(pose)
            };
            self.queue.write_buffer(
                buffer,
                0,
                bytemuck::cast_slice(&[CameraUniform::new(
                    projection * part,
                    self.video,
                    crate::reveal::Reveal::done(),
                )
                .attached_to(camera.camera_to_world() * part)]),
            );
        }
        // The hands arrive in camera space, so their pose is the identity.
        self.queue.write_buffer(
            &self.hands_camera_buffer,
            0,
            bytemuck::cast_slice(&[CameraUniform::new(
                projection,
                self.video,
                crate::reveal::Reveal::done(),
            )
            .attached_to(camera.camera_to_world())]),
        );

        laps.lap(Phase::Upload);
        use wgpu::CurrentSurfaceTexture as Cst;
        let acquired = self.surface.get_current_texture();
        laps.lap(Phase::Acquire);
        let (frame, suboptimal) = match acquired {
            Cst::Success(frame) => (frame, false),
            // Acquired, but the surface has moved on. Draw it anyway — a
            // slightly stale frame beats a dropped one — and reconfigure after
            // it is presented: configuring while the frame is still held is a
            // validation error, and a panic. Vulkan on Wayland reports this
            // routinely (the compositor sizes the window after the surface was
            // made), so on Linux it was the first frame.
            Cst::Suboptimal(frame) => (frame, true),
            Cst::Outdated | Cst::Lost => {
                self.reconfigure();
                return Ok(false);
            }
            // Minimised or behind another window: there is nothing to draw to,
            // and spinning on it would burn a core for no pixels.
            Cst::Occluded | Cst::Timeout => return Ok(false),
            Cst::Validation => return Err("the surface rejected this frame".into()),
        };
        // Decided **once** and used in both places that care — see
        // `draws_viewmodel`.
        let draw_viewmodel = draws_viewmodel(
            self.viewmodel_verts,
            self.prop_model.is_some() || self.props.hands_visible(),
        );
        let draw_pip = pip.is_some();
        let view = frame
            .texture
            .create_view(&wgpu::TextureViewDescriptor::default());
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("frame"),
            });
        if let Some(timer) = self.gpu_timer.as_mut() {
            timer.begin(&mut encoder);
        }
        let mut cost = FrameCost::default();
        let count = |cost: &mut FrameCost, draws: u32, verts: u64| {
            cost.draws += draws;
            cost.triangles += verts / 3;
        };

        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("main"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &self.scene.color,
                    depth_slice: None,
                    // Resolving here rather than in the view-model pass would
                    // resolve a frame that is not finished; resolving in *both*
                    // would resolve twice. It belongs on the last pass that
                    // touches the scene, which is the view model's when there is
                    // one — see below.
                    // The **same** predicate the pass below is gated on, and it
                    // has to be: if the two disagree the scene resolves twice
                    // or never, which is a black or half-drawn frame rather
                    // than an error.
                    resolve_target: if draw_viewmodel || draw_pip {
                        None
                    } else {
                        self.scene.resolve.as_ref()
                    },
                    ops: wgpu::Operations {
                        // The map's fog colour, so geometry fading into the
                        // distance meets a matching background rather than a
                        // hard edge against the void. On a map open to the sky
                        // the dome covers this whole clear anyway; with the sky
                        // off it is the flat horizon the dome would have drawn.
                        // Run backwards through the tone curve, so it reaches
                        // the window as the map's own hex — the browser never
                        // tone maps its clear colour either.
                        load: wgpu::LoadOp::Clear({
                            let a = &self.lighting.atmosphere;
                            let c = crate::atmosphere::display_hex_to_scene(if self.is_3d {
                                a.sky_horizon
                            } else {
                                a.fog_color
                            });
                            wgpu::Color {
                                r: c[0] as f64,
                                g: c[1] as f64,
                                b: c[2] as f64,
                                a: 1.0,
                            }
                        }),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: &self.scene.depth,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(1.0),
                        store: wgpu::StoreOp::Store,
                    }),
                    stencil_ops: None,
                }),
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });

            if draw_sky {
                // First, with no depth test or write: everything after lands on
                // top of it.
                pass.set_pipeline(&self.sky_pipeline);
                pass.set_bind_group(0, &self.sky_bind_group, &[]);
                pass.draw(0..3, 0..1);
                count(&mut cost, 1, 3);
            }

            pass.set_pipeline(&self.pipeline);
            pass.set_bind_group(0, &self.camera_bind_group, &[]);
            let detail_bg = if self.is_3d {
                &self.detail_bind_group_3d
            } else {
                &self.detail_bind_group
            };
            pass.set_bind_group(1, detail_bg, &[]);
            pass.set_bind_group(2, &self.shadow.bind_group, &[]);
            pass.set_bind_group(3, &self.pbr.bind_group, &[]);
            // A blank draft in the designer has no triangles, and wgpu panics on
            // binding an empty buffer ("buffer slice can not be empty") — the
            // first frame of `--new` used to be its last. No cells to draw then
            // either, so the loop below is a no-op.
            if self.world_verts > 0 {
                pass.set_vertex_buffer(0, self.world_buffer.slice(..));
            }
            // Instance-rate: each draw's first instance picks its light mask,
            // and it stays bound for the bodies after, which draw as instance 0.
            pass.set_vertex_buffer(1, self.world_mask_buffer.slice(..));
            // The cells in view, nearest first — see `world_chunks`.
            for &i in &self.world_visible {
                let range = self.world_chunks[i as usize].vertices.clone();
                count(&mut cost, 1, range.len() as u64);
                pass.draw(range, i + 1..i + 2);
            }
            if self.body_verts > 0 {
                // Bodies, grenades and hitbox wireframes: the same pipeline, a
                // camera whose build-in is finished. A player standing in a map
                // that is still arriving does not arrive with it.
                pass.set_bind_group(0, &self.settled_bind_group, &[]);
                pass.set_vertex_buffer(0, self.body_buffer.slice(..));
                pass.draw(0..self.body_verts, 0..1);
                count(&mut cost, 1, self.body_verts as u64);
                pass.set_bind_group(0, &self.camera_bind_group, &[]);
            }
            // After the world and the untextured bodies, into the same depth
            // buffer: an operator behind a wall is hidden by the wall, and the
            // hitbox wireframes still overlay it.
            if let Some(ct) = self.characters_ct.as_ref() {
                ct.draw(&mut pass, &self.settled_bind_group, &self.shadow.bind_group);
                let (d, v) = ct.draw_cost();
                count(&mut cost, d, v);
            }
            if let Some(t) = self.characters_t.as_ref() {
                t.draw(&mut pass, &self.settled_bind_group, &self.shadow.bind_group);
                let (d, v) = t.draw_cost();
                count(&mut cost, d, v);
            }

            // Translucent volumes last, inside the *same* pass. Deliberately not
            // a pass of its own: a second one would have to take over resolving
            // the multisampled target, and that choice already moves between the
            // main and view-model passes depending on whether a weapon is drawn.
            // Adding a third claimant to it is how a frame ends up resolved
            // twice, or not at all.
            //
            // Last because they blend: everything opaque has to be in the colour
            // buffer already for a cloud to be blended *over* it.
            if self.volume_verts > 0 {
                pass.set_pipeline(&self.volume_pipeline);
                // Re-bound because the volume pipeline has its own layout, which
                // invalidates the groups the world pipeline had set.
                pass.set_bind_group(0, &self.camera_bind_group, &[]);
                pass.set_bind_group(3, &self.smoke_bind_group, &[]);
                pass.set_vertex_buffer(0, self.volume_buffer.slice(..));
                pass.draw(0..self.volume_verts, 0..1);
                count(&mut cost, 1, self.volume_verts as u64);
            }
        }

        if draw_viewmodel {
            // A second pass purely to **clear the depth buffer**. A weapon is
            // two and a half cubes long and lives inside the player's own
            // collision radius, so drawn against the world's depth it is sawn in
            // half by every wall you stand near — and it keeps its own depth
            // sorting, so the barrel still occludes the magazine behind it.
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("viewmodel"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &self.scene.color,
                    depth_slice: None,
                    // The last pass into the scene when no PiP follows it.
                    resolve_target: if draw_pip {
                        None
                    } else {
                        self.scene.resolve.as_ref()
                    },
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Load,
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: &self.scene.depth,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(1.0),
                        store: wgpu::StoreOp::Store,
                    }),
                    stencil_ops: None,
                }),
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            // The prop first, then the box geometry — which with a prop loaded
            // is only the muzzle flare, and has to land on top of the barrel it
            // comes out of.
            // The hands before the weapon: the depth test sorts them where they
            // overlap, and the gun is the last thing written — the thing a
            // player is looking at.
            self.props.draw_hands(&mut pass, &self.hands_bind_group);
            self.props.draw(&mut pass, &self.prop_bind_groups);
            let (d, v) = self.props.draw_cost();
            count(&mut cost, d, v);

            // Guarded on its own, because the pass now runs for a prop with no
            // CPU vertices behind it — which is the common case, and the one
            // that used to be drawn as nothing at all.
            if self.viewmodel_verts > 0 {
                pass.set_pipeline(&self.pipeline);
                pass.set_bind_group(0, &self.viewmodel_bind_group, &[]);
                // The same pipeline, so the same layout: group 1 must be bound
                // even though the weapon in your hands is one flat colour per
                // face and the grain on it is invisible at that scale.
                pass.set_bind_group(1, &self.detail_bind_group, &[]);
                pass.set_bind_group(2, &self.shadow.bind_group, &[]);
                pass.set_bind_group(3, &self.pbr.bind_group, &[]);
                pass.set_vertex_buffer(0, self.viewmodel_buffer.slice(..));
                // Instance 0: every light. The pipeline takes the mask buffer,
                // so it has to be bound even for a draw that is not a cell.
                pass.set_vertex_buffer(1, self.world_mask_buffer.slice(..));
                pass.draw(0..self.viewmodel_verts, 0..1);
                count(&mut cost, 1, self.viewmodel_verts as u64);
            }
        }

        if let Some((_, [px, py, pw, ph])) = pip {
            let sx = self.scene.width as f32 / self.config.width.max(1) as f32;
            let sy = self.scene.height as f32 / self.config.height.max(1) as f32;
            let vx = (px * sx).max(0.0);
            let vy = (py * sy).max(0.0);
            let vw = (pw * sx).max(1.0).min(self.scene.width as f32 - vx);
            let vh = (ph * sy).max(1.0).min(self.scene.height as f32 - vy);
            if vw >= 4.0 && vh >= 4.0 {
                let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("pip"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &self.scene.color,
                        depth_slice: None,
                        resolve_target: self.scene.resolve.as_ref(),
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Load,
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                        view: &self.scene.depth,
                        depth_ops: Some(wgpu::Operations {
                            load: wgpu::LoadOp::Clear(1.0),
                            store: wgpu::StoreOp::Store,
                        }),
                        stencil_ops: None,
                    }),
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
                pass.set_viewport(vx, vy, vw, vh, 0.0, 1.0);
                pass.set_scissor_rect(vx as u32, vy as u32, vw as u32, vh as u32);
                if draw_sky {
                    pass.set_pipeline(&self.sky_pipeline);
                    pass.set_bind_group(0, &self.sky_bind_group, &[]);
                    pass.draw(0..3, 0..1);
                }
                pass.set_pipeline(&self.pipeline);
                pass.set_bind_group(0, &self.pip_camera_bind_group, &[]);
                let detail_bg = if self.is_3d {
                    &self.detail_bind_group_3d
                } else {
                    &self.detail_bind_group
                };
                pass.set_bind_group(1, detail_bg, &[]);
                pass.set_bind_group(2, &self.shadow.bind_group, &[]);
                pass.set_bind_group(3, &self.pbr.bind_group, &[]);
                if self.world_verts > 0 {
                    pass.set_vertex_buffer(0, self.world_buffer.slice(..));
                    pass.set_vertex_buffer(1, self.world_mask_buffer.slice(..));
                    for (i, chunk) in self.world_chunks.iter().enumerate() {
                        pass.draw(chunk.vertices.clone(), (i as u32) + 1..(i as u32) + 2);
                    }
                }
                if self.volume_verts > 0 {
                    pass.set_pipeline(&self.volume_pipeline);
                    pass.set_bind_group(0, &self.pip_camera_bind_group, &[]);
                    pass.set_bind_group(3, &self.smoke_bind_group, &[]);
                    pass.set_vertex_buffer(0, self.volume_buffer.slice(..));
                    pass.draw(0..self.volume_verts, 0..1);
                }
            }
        }

        // The scene, scaled into the window — with bloom and sharpening on the
        // way when they are on. Always drawn, even at 100% with both off:
        // branching on "the scale happens to be 1" would give the common case
        // its own untested code path, and a full-screen textured triangle is
        // nothing next to the world it is copying.
        self.post.encode(&mut encoder, &view);

        if self.overlay.has_vertices() {
            // Last, over everything, with no depth attachment at all: the HUD is
            // not in the world and has nothing to be behind.
            //
            // **On the swapchain, not the scene**: the HUD is drawn at native
            // resolution whatever the render scale is. 5×7 glyphs upscaled from
            // 50% are unreadable, and the HUD costs nothing to draw at full size.
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("overlay"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Load,
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            self.overlay.draw(&mut pass);
        }

        extra(ExtraPass {
            device: &self.device,
            queue: &self.queue,
            encoder: &mut encoder,
            view: &view,
            size: (self.config.width, self.config.height),
        });
        if let Some(timer) = self.gpu_timer.as_mut() {
            timer.end(&mut encoder);
        }
        // The finished picture, HUD and all, copied out before it is shown.
        let readback = std::mem::take(&mut self.capture_wanted).then(|| {
            let (width, height) = (frame.texture.width(), frame.texture.height());
            let padded = (width * 4).div_ceil(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT)
                * wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
            let buffer = self.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("capture"),
                size: padded as u64 * height as u64,
                usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            encoder.copy_texture_to_buffer(
                wgpu::TexelCopyTextureInfo {
                    texture: &frame.texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::TexelCopyBufferInfo {
                    buffer: &buffer,
                    layout: wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(padded),
                        rows_per_image: Some(height),
                    },
                },
                wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
            );
            (buffer, width, height, padded)
        });
        let commands = encoder.finish();
        laps.lap(Phase::Encode);
        self.queue.submit(Some(commands));
        if let Some(timer) = self.gpu_timer.as_mut() {
            timer.submitted();
        }
        laps.lap(Phase::Submit);
        // Presented through the queue in wgpu 30, not off the texture.
        self.queue.present(frame);
        if let Some((buffer, width, height, padded)) = readback {
            self.captured = self.read_back(&buffer, width, height, padded);
        }
        if suboptimal {
            self.reconfigure();
        }
        laps.lap(Phase::Present);
        self.last_cost = cost;
        self.last_phases = laps.times;
        Ok(true)
    }

    /// Wait for a copy to land and take its pixels. Stalls the frame, which an
    /// export can afford and nothing else asks for.
    fn read_back(
        &self,
        buffer: &wgpu::Buffer,
        width: u32,
        height: u32,
        padded: u32,
    ) -> Option<CapturedFrame> {
        let slice = buffer.slice(..);
        slice.map_async(wgpu::MapMode::Read, |_| {});
        self.device
            .poll(wgpu::PollType::Wait {
                submission_index: None,
                timeout: None,
            })
            .ok()?;
        let pixels = {
            let data = slice.get_mapped_range().ok()?;
            crate::export::unpad(&data, width, height, padded)
        };
        buffer.unmap();
        Some(CapturedFrame {
            width,
            height,
            bgra: matches!(
                self.config.format,
                wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Bgra8UnormSrgb
            ),
            pixels,
        })
    }

    fn reconfigure(&mut self) {
        self.surface.configure(&self.device, &self.config);
        self.rebuild_scene();
    }

    fn rebuild_scene(&mut self) {
        self.scene = create_scene(
            &self.device,
            &self.config,
            self.video.render_scale,
            self.video.samples(),
        );
        // The post chain holds *views* of the scene, so it is stale the moment
        // the texture behind it is replaced. Forgetting this draws the previous
        // frame's scene, or a texture that has been freed.
        self.post.resize(
            &self.device,
            self.scene.sampled(),
            self.scene.width,
            self.scene.height,
        );
    }

    /// Apply a change from the pause menu.
    ///
    /// Each knob rebuilds only what it invalidates: vsync is a surface
    /// reconfigure, the sample count is a pipeline rebuild *and* a scene
    /// rebuild, and the render scale is a scene rebuild alone. Quality also
    /// carries the shader's fog and detail, which need nothing rebuilt at all —
    /// they are uniform data, written next frame.
    /// The flashbang's afterimage for the next frame: its strength, and whether
    /// to take a new ghost from that frame's scene first. See `post.rs`.
    pub fn set_flash(&mut self, afterimage: f32, capture: bool) {
        self.post.set_flash(&self.queue, afterimage, capture);
    }

    pub fn set_video(&mut self, video: Video) {
        let samples_changed = video.samples() != self.video.samples();
        let scale_changed = (video.render_scale - self.video.render_scale).abs() > 1e-4;
        let vsync_changed = video.vsync != self.video.vsync;
        let latency_changed = video.frame_latency != self.video.frame_latency;
        let shadow_changed = video.shadow_level != self.video.shadow_level;
        let textures_changed =
            video.textures != self.video.textures || video.anisotropy != self.video.anisotropy;
        self.video = video;

        // Uniform data: written now, read next frame, nothing rebuilt.
        self.post.set(
            &self.device,
            &self.queue,
            video.bloom,
            video.sharpen,
            video.fxaa,
        );
        if shadow_changed {
            self.rebake_shadow();
        }
        if textures_changed {
            // Into the existing layout, so every pipeline built against it
            // stays valid; only the bind group and its textures are new.
            //
            // **On a worker thread.** Generating and mipmapping every layer
            // was measured at 0.5 s at Low and 1.9 s at High, all of it on the
            // frame thread: the game froze for two seconds when the setting
            // changed. The old textures keep drawing until the new ones land
            // (`take_rebuilt_textures`). A newer change replaces the receiver,
            // which drops the older build's result on the floor when it ends.
            let (tx, rx) = std::sync::mpsc::channel();
            let device = self.device.clone();
            let queue = self.queue.clone();
            let layout = self.pbr.layout.clone();
            let (size, anisotropy) = (video.textures.size(), video.anisotropy);
            let environment = crate::textures3d::EnvironmentViews::of(&self.environment);
            let build = move || {
                let (bind_group, texture) = crate::textures3d::bind_group_around(
                    &device,
                    &queue,
                    &layout,
                    size,
                    anisotropy,
                    &environment,
                );
                let _ = tx.send((bind_group, texture));
            };
            match std::thread::Builder::new()
                .name("hassault-textures".into())
                .spawn(build)
            {
                Ok(_) => self.pbr_pending = Some(rx),
                Err(e) => eprintln!("hassault: texture rebuild thread did not start: {e}"),
            }
        }
        if latency_changed {
            self.config.desired_maximum_frame_latency = video.frame_latency.clamp(1, 3);
            self.surface.configure(&self.device, &self.config);
        }

        if samples_changed {
            self.pipeline = world_pipeline(
                &self.device,
                &self.world_layout,
                &self.shader,
                SCENE_FORMAT,
                video.samples(),
            );
            // The translucent volumes draw **inside the same pass** — see the
            // comment at the `volume_pipeline` call — so their multisample state
            // has to move with it too. Missed here originally, and the failure is
            // the nastiest of the three: it needs a smoke cloud on screen to
            // fire, so switching quality in an empty room looks like it worked
            // and the crash lands on somebody's grenade a match later.
            self.volume_pipeline = volume_pipeline(
                &self.device,
                &self.volume_layout,
                &self.shader,
                SCENE_FORMAT,
                video.samples(),
            );
            // The sky draws first in that same pass, so it moves with it.
            self.sky_pipeline = sky_pipeline(
                &self.device,
                &self.sky_layout,
                &self.shader,
                SCENE_FORMAT,
                video.samples(),
            );
            // The character pass draws into the same attachment, so its
            // multisample state has to move with it — a pipeline left at the old
            // count is a validation error on the next frame, not a soft failure.
            if let Some(ct) = self.characters_ct.as_mut() {
                ct.rebuild(
                    &self.device,
                    &self.camera_layout,
                    &self.shadow.layout,
                    SCENE_FORMAT,
                    video.samples(),
                );
            }
            if let Some(t) = self.characters_t.as_mut() {
                t.rebuild(
                    &self.device,
                    &self.camera_layout,
                    &self.shadow.layout,
                    SCENE_FORMAT,
                    video.samples(),
                );
            }
            // And the prop pass, for the same reason and with the same failure:
            // it draws into that attachment too, so a pipeline left at the old
            // sample count is a validation error on the next frame rather than
            // a weapon that merely looks wrong.
            self.props.rebuild(
                &self.device,
                &self.camera_layout,
                SCENE_FORMAT,
                video.samples(),
            );
        }
        if vsync_changed {
            let caps = self.surface.get_capabilities(&self.adapter);
            self.config.present_mode = pick_present_mode(&caps.present_modes, video.vsync);
            self.surface.configure(&self.device, &self.config);
        }
        if samples_changed || scale_changed {
            self.rebuild_scene();
        }
    }

    pub fn video(&self) -> Video {
        self.video
    }

    /// The resolution the world is actually drawn at, for the title bar. Worth
    /// reporting: a render scale is invisible in a screenshot and the number is
    /// the whole point of the setting.
    pub fn scene_size(&self) -> (u32, u32) {
        (self.scene.width, self.scene.height)
    }
}

/// The per-instance light masks for `cells` cells of the world plus instance 0,
/// which starts (and stays) every light, so anything drawn before the first
/// frame's masks are written is lit, not dark.
fn mask_buffer(device: &wgpu::Device, cells: usize) -> wgpu::Buffer {
    let masks = vec![crate::world_chunks::ALL_LIGHTS; cells + 1];
    device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: Some("world-light-masks"),
        contents: bytemuck::cast_slice(&masks),
        usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
    })
}

/// The world/bodies/view-model pipeline.
///
/// A function rather than an inline block because the **sample count is a
/// setting**: changing quality rebuilds this, and a pipeline whose multisample
/// state disagrees with the attachment it draws into is a validation error, not
/// a wrong-looking frame.
fn world_pipeline(
    device: &wgpu::Device,
    layout: &wgpu::PipelineLayout,
    shader: &wgpu::ShaderModule,
    format: wgpu::TextureFormat,
    samples: u32,
) -> wgpu::RenderPipeline {
    device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("hassault-pipeline"),
        layout: Some(layout),
        vertex: wgpu::VertexState {
            module: shader,
            entry_point: Some("vs_world"),
            buffers: &[
                Some(Vertex::layout()),
                // The per-cell light mask, one per instance: `vs_world`.
                Some(wgpu::VertexBufferLayout {
                    array_stride: 8,
                    step_mode: wgpu::VertexStepMode::Instance,
                    attributes: &wgpu::vertex_attr_array![8 => Uint32x2],
                }),
            ],
            compilation_options: Default::default(),
        },
        fragment: Some(wgpu::FragmentState {
            module: shader,
            entry_point: Some("fs_main"),
            targets: &[Some(wgpu::ColorTargetState {
                format,
                blend: Some(wgpu::BlendState::REPLACE),
                write_mask: wgpu::ColorWrites::ALL,
            })],
            compilation_options: Default::default(),
        }),
        primitive: wgpu::PrimitiveState {
            topology: wgpu::PrimitiveTopology::TriangleList,
            strip_index_format: None,
            // The mesher winds every quad counter-clockwise as seen from the
            // open side, which is precisely what makes back-face culling free
            // here: every surface exists once and faces the space you can stand
            // in, so there is nothing to draw on the far side.
            front_face: wgpu::FrontFace::Ccw,
            cull_mode: None,
            polygon_mode: wgpu::PolygonMode::Fill,
            unclipped_depth: false,
            conservative: false,
        },
        depth_stencil: Some(wgpu::DepthStencilState {
            format: DEPTH_FORMAT,
            depth_write_enabled: Some(true),
            depth_compare: Some(wgpu::CompareFunction::Less),
            stencil: wgpu::StencilState::default(),
            bias: wgpu::DepthBiasState::default(),
        }),
        multisample: wgpu::MultisampleState {
            count: samples,
            ..Default::default()
        },
        multiview_mask: None,
        cache: None,
    })
}

/// The translucent pass: smoke and fire.
///
/// Three departures from `world_pipeline`, each of which is a visible bug if
/// forgotten:
///
/// - **`depth_write_enabled: false`.** A cloud that wrote depth would hide
///   whatever is drawn after it — including the operators standing in it, which
///   is the one thing a smoke must never do.
/// - **`cull_mode: None`.** Walking into smoke has to fill the screen, and that
///   means drawing the far wall of the sphere as seen from inside. With back
///   faces culled a cloud simply vanishes as you enter it.
/// - **Alpha blending**, obviously — but note it still `depth_compare: Less`, so
///   a cloud behind a wall is hidden by the wall.
fn volume_pipeline(
    device: &wgpu::Device,
    layout: &wgpu::PipelineLayout,
    shader: &wgpu::ShaderModule,
    format: wgpu::TextureFormat,
    samples: u32,
) -> wgpu::RenderPipeline {
    device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("volume-pipeline"),
        layout: Some(layout),
        vertex: wgpu::VertexState {
            module: shader,
            entry_point: Some("vs_volume"),
            buffers: &[Some(VolumeVertex::layout())],
            compilation_options: Default::default(),
        },
        fragment: Some(wgpu::FragmentState {
            module: shader,
            entry_point: Some("fs_volume"),
            targets: &[Some(wgpu::ColorTargetState {
                format,
                blend: Some(wgpu::BlendState::ALPHA_BLENDING),
                write_mask: wgpu::ColorWrites::ALL,
            })],
            compilation_options: Default::default(),
        }),
        primitive: wgpu::PrimitiveState {
            topology: wgpu::PrimitiveTopology::TriangleList,
            strip_index_format: None,
            front_face: wgpu::FrontFace::Ccw,
            cull_mode: None,
            polygon_mode: wgpu::PolygonMode::Fill,
            unclipped_depth: false,
            conservative: false,
        },
        depth_stencil: Some(wgpu::DepthStencilState {
            format: DEPTH_FORMAT,
            depth_write_enabled: Some(false),
            depth_compare: Some(wgpu::CompareFunction::Less),
            stencil: wgpu::StencilState::default(),
            bias: wgpu::DepthBiasState::default(),
        }),
        multisample: wgpu::MultisampleState {
            count: samples,
            ..Default::default()
        },
        multiview_mask: None,
        cache: None,
    })
}

/// Allocate the offscreen scene at `scale` of the surface, with `samples`.
fn create_scene(
    device: &wgpu::Device,
    config: &wgpu::SurfaceConfiguration,
    scale: f32,
    samples: u32,
) -> SceneTargets {
    // At least one pixel each way: a window dragged to nothing, times a 50%
    // scale, is a zero-sized texture and a validation error.
    //
    // And at most what the adapter will actually allocate. Supersampling made
    // this reachable: 2.0 on a 4K display asks for 7680×4320, which is past what
    // some adapters allow, and the failure is a validation error at texture
    // creation — a hard stop on the frame the setting is applied, not a picture
    // that quietly stays sharp. The device's own limit is the honest bound
    // (`request_device` raised it to the adapter's via `using_resolution`), and
    // clamping preserves the aspect ratio by scaling both axes together rather
    // than squashing one.
    let cap = device.limits().max_texture_dimension_2d.max(1);
    let mut width = ((config.width as f32 * scale).round() as u32).max(1);
    let mut height = ((config.height as f32 * scale).round() as u32).max(1);
    if width > cap || height > cap {
        let shrink = (cap as f32 / width.max(height) as f32).min(1.0);
        width = ((width as f32 * shrink).round() as u32).clamp(1, cap);
        height = ((height as f32 * shrink).round() as u32).clamp(1, cap);
    }
    let size = wgpu::Extent3d {
        width,
        height,
        depth_or_array_layers: 1,
    };
    let color = device
        .create_texture(&wgpu::TextureDescriptor {
            label: Some("scene-color"),
            size,
            mip_level_count: 1,
            sample_count: samples,
            dimension: wgpu::TextureDimension::D2,
            format: SCENE_FORMAT,
            // `TEXTURE_BINDING` even when multisampled: it costs nothing, and a
            // usage flag missing at 4× only shows up when somebody selects High.
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        })
        .create_view(&wgpu::TextureViewDescriptor::default());
    let resolve = (samples > 1).then(|| {
        device
            .create_texture(&wgpu::TextureDescriptor {
                label: Some("scene-resolve"),
                size,
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: SCENE_FORMAT,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                    | wgpu::TextureUsages::TEXTURE_BINDING,
                view_formats: &[],
            })
            .create_view(&wgpu::TextureViewDescriptor::default())
    });
    let depth = device
        .create_texture(&wgpu::TextureDescriptor {
            label: Some("depth"),
            size,
            mip_level_count: 1,
            // The depth attachment's count must match the colour's, always.
            sample_count: samples,
            dimension: wgpu::TextureDimension::D2,
            format: DEPTH_FORMAT,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        })
        .create_view(&wgpu::TextureViewDescriptor::default());
    SceneTargets {
        color,
        resolve,
        depth,
        width,
        height,
    }
}

/// The sky dome: a fullscreen triangle drawn first in the main pass.
///
/// It shares the main pass's attachments, so its multisample state and depth
/// format must match theirs — but it neither tests nor writes depth, because it
/// is drawn before anything it could be behind.
fn sky_pipeline(
    device: &wgpu::Device,
    layout: &wgpu::PipelineLayout,
    shader: &wgpu::ShaderModule,
    format: wgpu::TextureFormat,
    samples: u32,
) -> wgpu::RenderPipeline {
    device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("sky-pipeline"),
        layout: Some(layout),
        vertex: wgpu::VertexState {
            module: shader,
            entry_point: Some("vs_sky"),
            buffers: &[],
            compilation_options: Default::default(),
        },
        fragment: Some(wgpu::FragmentState {
            module: shader,
            entry_point: Some("fs_sky"),
            targets: &[Some(wgpu::ColorTargetState {
                format,
                blend: Some(wgpu::BlendState::REPLACE),
                write_mask: wgpu::ColorWrites::ALL,
            })],
            compilation_options: Default::default(),
        }),
        primitive: wgpu::PrimitiveState::default(),
        depth_stencil: Some(wgpu::DepthStencilState {
            format: DEPTH_FORMAT,
            depth_write_enabled: Some(false),
            depth_compare: Some(wgpu::CompareFunction::Always),
            stencil: wgpu::StencilState::default(),
            bias: wgpu::DepthBiasState::default(),
        }),
        multisample: wgpu::MultisampleState {
            count: samples,
            ..Default::default()
        },
        multiview_mask: None,
        cache: None,
    })
}

/// Lowest latency first, unless vsync was asked for. See the `present_mode`
/// comment above.
///
/// `Fifo` is the *only* mode the spec guarantees, which is why it is the tail of
/// both lists rather than only the vsync one: a surface that supports neither
/// `Immediate` nor `Mailbox` still has to present something.
fn pick_present_mode(available: &[wgpu::PresentMode], vsync: bool) -> wgpu::PresentMode {
    let wanted: &[wgpu::PresentMode] = if vsync {
        &[wgpu::PresentMode::AutoVsync, wgpu::PresentMode::Fifo]
    } else {
        &[
            wgpu::PresentMode::Immediate,
            wgpu::PresentMode::Mailbox,
            wgpu::PresentMode::AutoNoVsync,
            wgpu::PresentMode::Fifo,
        ]
    };
    for wanted in wanted.iter().copied() {
        if available.contains(&wanted) {
            return wanted;
        }
    }
    // Always supported by the spec, so this is unreachable in practice.
    wgpu::PresentMode::Fifo
}

/// Whether the view-model pass runs at all this frame.
///
/// It is `||`, and that is the whole of a bug that made the four weapons with
/// GLB models invisible except for the two frames after a shot.
/// `WeaponViewModel::vertices` deliberately emits nothing but the muzzle flare
/// once a prop is fitted — the prop *is* the gun, and pushing the boxes as well
/// would draw a box gun inside the real one — so keying the pass on the vertex
/// count alone drew the prop only while a flare existed. **A prop is a reason to
/// run this pass on its own.**
///
/// A function rather than an expression inlined twice because the *same* answer
/// has to reach two places: the pass below, and the main pass's MSAA
/// `resolve_target`, which hands the resolve to whichever pass is last. If those
/// two disagree the scene resolves twice or never — a black or half-drawn frame,
/// with no error anywhere.
fn draws_viewmodel(viewmodel_verts: u32, has_prop: bool) -> bool {
    viewmodel_verts > 0 || has_prop
}

/// The view model's projection.
///
/// **The camera's own field of view**, not a narrower one. Many shooters give a
/// view model its own FOV, but this one is a port: three.js draws the browser's
/// weapon through the single scene camera, so a different angle here would make
/// the same weapon at the same `HOME` a different size on screen — which is the
/// one thing the port exists not to do. Only the depth range differs, and only
/// because a weapon 1.4 cubes away has no use for a far plane at 2000.
fn viewmodel_projection(fov_degrees: f32, width: u32, height: u32) -> glam::Mat4 {
    let aspect = if height == 0 {
        1.0
    } else {
        (width.max(1) as f32) / (height as f32)
    };
    // `directx`, matching `camera.rs` — 0..1 depth, Y-up. `vulkan` is also 0..1
    // and Y-*down*, which would hang the weapon off the top of the screen.
    glam::camera::rh::proj::directx::perspective(
        fov_degrees.to_radians(),
        aspect,
        VIEWMODEL_NEAR,
        VIEWMODEL_FAR,
    )
}

/// Interleave the mesher's parallel arrays into what the GPU wants.
///
/// The mesher emits three separate `Vec<f32>` because that keeps it free of any
/// renderer type and testable with no device. This is the one place that costs
/// anything, and it runs once per map load.
pub fn mesh_vertices(mesh: &MeshData) -> Vec<Vertex> {
    let count = mesh.positions.len() / 3;
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let uv = if i * 2 + 1 < mesh.uvs.len() {
            [mesh.uvs[i * 2], mesh.uvs[i * 2 + 1]]
        } else {
            [0.0, 0.0]
        };
        let material = if i < mesh.materials.len() {
            mesh.materials[i]
        } else {
            0.0
        };
        out.push(Vertex {
            position: [
                mesh.positions[i * 3],
                mesh.positions[i * 3 + 1],
                mesh.positions[i * 3 + 2],
            ],
            normal: [
                mesh.normals[i * 3],
                mesh.normals[i * 3 + 1],
                mesh.normals[i * 3 + 2],
            ],
            color: [
                mesh.colors[i * 3],
                mesh.colors[i * 3 + 1],
                mesh.colors[i * 3 + 2],
            ],
            uv,
            material,
            ao: mesh.ao.get(i).copied().unwrap_or(1.0),
            bounce: mesh.bounce.get(i).map_or(NO_BOUNCE, |&b| pack_bounce(b)),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_prop_alone_is_enough_to_run_the_view_model_pass() {
        // The regression. A fitted prop emits no CPU vertices except during the
        // ~55 ms muzzle flare, so keying the pass on the vertex count drew the
        // gun for two frames after a shot and never otherwise.
        assert!(
            draws_viewmodel(0, true),
            "a prop with no flare is still a weapon in your hands",
        );
        // The flare, and the box models that have no prop at all.
        assert!(draws_viewmodel(36, true));
        assert!(draws_viewmodel(288, false));
        // Nothing to draw: dead, in the menu, or not yet joined. `prop_model`
        // returns `None` when the view model is not visible, which is what makes
        // this reachable with a prop loaded.
        assert!(!draws_viewmodel(0, false));
    }

    #[test]
    fn present_modes_are_chosen_lowest_latency_first() {
        use wgpu::PresentMode::*;
        assert_eq!(
            pick_present_mode(&[Fifo, Mailbox, Immediate], false),
            Immediate
        );
        assert_eq!(pick_present_mode(&[Fifo, Mailbox], false), Mailbox);
        // Vsync last, but always available — the guaranteed floor.
        assert_eq!(pick_present_mode(&[Fifo], false), Fifo);
        assert_eq!(pick_present_mode(&[], false), Fifo);
    }

    #[test]
    fn asking_for_vsync_gets_vsync_even_where_something_faster_exists() {
        use wgpu::PresentMode::*;
        // The whole point of the setting: somebody who can see tearing asked for
        // it to stop, and a "lowest latency first" list that ignored them would
        // make the toggle do nothing on exactly the hardware that has the
        // faster modes.
        assert_eq!(pick_present_mode(&[Fifo, Mailbox, Immediate], true), Fifo);
        // And a surface with no Fifo at all still presents something.
        assert_eq!(pick_present_mode(&[Immediate], true), Fifo);
    }

    #[test]
    fn a_vertex_is_laid_out_the_way_the_shader_reads_it() {
        // The shader indexes by byte offset. If `repr(C)` were ever dropped,
        // Rust would be free to reorder these and the colours would arrive in
        // the normal's slot with no error anywhere.
        assert_eq!(std::mem::size_of::<Vertex>(), 13 * 4 + 8);
        let v = Vertex {
            position: [1.0, 2.0, 3.0],
            normal: [4.0, 5.0, 6.0],
            color: [7.0, 8.0, 9.0],
            uv: [10.0, 11.0],
            material: 12.0,
            ao: 13.0,
            bounce: pack_bounce([0.5, 2.0, 0.0]),
        };
        let bytes: &[u8] = bytemuck::bytes_of(&v);
        let floats: &[f32] = bytemuck::cast_slice(&bytes[..13 * 4]);
        assert_eq!(
            floats,
            &[1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0, 11.0, 12.0, 13.0]
        );
        // `6 => Float16x4` at byte 52: the bounce, as half floats.
        let halves: &[u16] = bytemuck::cast_slice(&bytes[13 * 4..]);
        let back: Vec<f32> = halves
            .iter()
            .map(|&h| half::f16::from_bits(h).to_f32())
            .collect();
        assert_eq!(back, vec![0.5, 2.0, 0.0, 0.0]);
        assert_eq!(Vertex::ATTRS[6].offset, 13 * 4);
    }

    #[test]
    fn the_view_model_projection_keeps_the_weapon_in_front_of_the_eye() {
        // Camera space looks down -Z. A point in front of the eye has to land
        // inside the 0..1 depth range; the `vulkan` convention would put it
        // there too but upside down, so the y sign is the half worth pinning.
        let m = viewmodel_projection(75.0, 1280, 800);
        let p = m * glam::Vec4::new(0.0, -0.5, -1.35, 1.0);
        assert!(p.w > 0.0, "the weapon fell behind the eye");
        let ndc = p / p.w;
        assert!((0.0..=1.0).contains(&ndc.z), "depth {ndc:?}");
        assert!(ndc.y < 0.0, "a weapon below the sight line drew above it");
    }

    #[test]
    fn interleaving_preserves_every_vertex() {
        let mesh = MeshData {
            positions: vec![0.0, 1.0, 2.0, 3.0, 4.0, 5.0],
            normals: vec![0.0, 1.0, 0.0, 0.0, 1.0, 0.0],
            colors: vec![0.5, 0.5, 0.5, 0.25, 0.25, 0.25],
            uvs: vec![0.0, 0.0, 1.0, 1.0],
            materials: vec![0.0, 1.0],
            ao: vec![0.5],
            bounce: vec![[0.25, 0.5, 1.0]],
            triangles: 0,
        };
        let verts = mesh_vertices(&mesh);
        assert_eq!(verts.len(), 2);
        assert_eq!(verts[1].position, [3.0, 4.0, 5.0]);
        assert_eq!(verts[1].color, [0.25, 0.25, 0.25]);
        assert_eq!(verts[1].uv, [1.0, 1.0]);
        assert_eq!(verts[1].material, 1.0);
        // A mesh with fewer AO values than vertices is unoccluded past them.
        assert_eq!(verts[0].ao, 0.5);
        assert_eq!(verts[1].ao, 1.0);
        // And without bounce past them.
        assert_eq!(verts[0].bounce, pack_bounce([0.25, 0.5, 1.0]));
        assert_eq!(verts[1].bounce, NO_BOUNCE);
    }
}
#[cfg(test)]
mod budget {
    use super::*;
    use crate::api::HitboxSpec;
    use crate::nades::NadePool;
    use crate::protocol::{NadeRow, PlayerRow, ZoneRow};

    /// The server's `MAX_PLAYERS`.
    const MAX_PLAYERS: usize = 16;

    fn crowd() -> Vec<PlayerRow> {
        (0..MAX_PLAYERS)
            .map(|i| PlayerRow {
                id: format!("p{i}"),
                alive: true,
                x: i as f32 * 4.0,
                y: 10.0,
                z: 2.0,
                ..Default::default()
            })
            .collect()
    }

    #[test]
    fn the_body_buffer_fits_a_full_match() {
        // The test that was missing. `MAX_BODY_VERTS` was 4096, justified by
        // arithmetic that treated a body as one box — true when it was written,
        // false once `bodies.rs` grew into an articulated operator of nineteen.
        // A body became 684 vertices, six players stopped fitting, and the only
        // symptom was a player not being drawn.
        //
        // Computed from the real builders rather than from a remembered number,
        // so it re-measures itself whenever a body changes shape.
        let rows = crowd();
        let hitbox = HitboxSpec::default();
        let mut verts = crate::bodies::build(&rows, "nobody", &hitbox);
        // The debug overlay rides the same buffer, so it is part of the budget.
        verts.extend(crate::bodies::build_hitboxes(&rows, "nobody", &hitbox));

        // Plus every grenade a round could plausibly have in the air at once.
        let mut pool = NadePool::default();
        let thrown: Vec<NadeRow> = (0..MAX_PLAYERS)
            .map(|i| NadeRow {
                id: format!("n{i}"),
                kind: "he".into(),
                fuse: 0.4,
                ..Default::default()
            })
            .collect();
        pool.sync(&thrown, &[]);
        pool.vertices(&mut verts);

        assert!(
            verts.len() <= MAX_BODY_VERTS,
            "a full match needs {} body vertices and the buffer holds {MAX_BODY_VERTS}; \
             the excess is silently not drawn",
            verts.len()
        );
    }

    #[test]
    fn the_volume_buffer_fits_a_round_full_of_smoke() {
        let mut pool = NadePool::default();
        // Effects share this buffer, so they share the budget: a full team's
        // worth of smoke *and* a shotgun volley from everyone at once.
        let clouds: Vec<ZoneRow> = (0..MAX_PLAYERS)
            .map(|i| ZoneRow {
                id: format!("z{i}"),
                kind: "smoke".into(),
                r: 6.0,
                left: 6.0,
                duration: 12.0,
                ..Default::default()
            })
            .collect();
        pool.sync(&[], &clouds);
        let mut out = Vec::new();
        crate::nades::volume_vertices(&pool, &mut out);

        let mut fx = crate::effects::EffectsPool::default();
        for i in 0..MAX_PLAYERS {
            // A shotgun is eight pellets, so eight tracers and eight impacts.
            let ends: Vec<[f32; 3]> = (0..8).map(|p| [i as f32, p as f32, 2.0]).collect();
            fx.shot([i as f32, 0.0, 2.0], &ends, &[], false, false);
        }
        // The eye placed *inside* the field of fire on purpose: a beam that
        // passes the camera is clipped into two pieces rather than one, so this
        // is the worst case for the budget as well as for the count.
        fx.vertices(&mut out, [8.0, 4.0, 2.0]);

        assert!(
            out.len() <= MAX_VOLUME_VERTS,
            "{} volume vertices, buffer holds {MAX_VOLUME_VERTS}",
            out.len()
        );
    }
}
