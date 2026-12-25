//! Render a modelled map (Dust II unless `PREVIEW_MAP` names another: the real GLB,
//! the real world shader, the photographed surfaces)
//! from a camera you choose, offscreen to a PNG. For looking at textures and
//! normal maps in place, lit by the map's served atmosphere (`served_atmosphere`).
//!
//! ```text
//! cargo run --release --example dust2_preview -- out.png x y z yaw pitch [fov]
//! ```
//!
//! `x y z` are in cubes (a standing eye is 4.5 high), `yaw` and `pitch` in degrees.
//! `PREVIEW_NO_BOUNCE=1` leaves out the map's baked bounce light.

use glam::Mat4;
use hassault_native::api::MapInfo;
use hassault_native::camera::Camera;
use hassault_native::renderer::{mesh_vertices, Vertex, DEPTH_FORMAT};
use wgpu::util::DeviceExt;

const WIDTH: u32 = 1600;
const HEIGHT: u32 = 900;
// What every scene pipeline draws into: the client's own linear half-float
// target, tone mapped afterwards by its post pass into `OUT_FORMAT`.
const FORMAT: wgpu::TextureFormat = hassault_native::renderer::SCENE_FORMAT;
const OUT_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8UnormSrgb;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let path = args
        .first()
        .cloned()
        .unwrap_or_else(|| "dust2_preview.png".into());
    let num = |i: usize, default: f32| args.get(i).and_then(|v| v.parse().ok()).unwrap_or(default);
    let camera = Camera {
        x: num(1, 110.0),
        y: num(2, 40.0),
        z: num(3, 4.5),
        yaw: num(4, 90.0),
        pitch: num(5, 0.0),
        roll: 0.0,
        fov: num(6, 80.0),
    };
    pollster::block_on(run(&path, camera));
}

/// The final pass's optional steps, from the environment: `PREVIEW_BLOOM=0.25`,
/// `PREVIEW_SHARPEN=0.3`, `PREVIEW_FXAA=1`, `PREVIEW_DITHER=1`. All off unset,
/// which is `display_once`.
fn preview_look() -> hassault_native::post::PostLook {
    let num = |key: &str| {
        std::env::var(key)
            .ok()
            .and_then(|v| v.parse::<f32>().ok())
            .unwrap_or(0.0)
    };
    let flag = |key: &str| std::env::var(key).map(|v| v == "1").unwrap_or(false);
    hassault_native::post::PostLook {
        bloom: num("PREVIEW_BLOOM"),
        sharpen: num("PREVIEW_SHARPEN"),
        fxaa: flag("PREVIEW_FXAA"),
        dither: flag("PREVIEW_DITHER"),
    }
}

/// `backend/modules/hassault/maps/<map>.json`'s `atmosphere` block, or the
/// modelled maps' default when the file or the block is missing.
fn served_atmosphere(map_name: &str) -> hassault_native::atmosphere::Atmosphere {
    let path = format!(
        "{}/../../backend/modules/hassault/maps/{map_name}.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let served = std::fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|map| serde_json::from_value(map.get("atmosphere")?.clone()).ok());
    match served {
        Some(atmosphere) => {
            println!("atmosphere: served by {map_name}.json");
            atmosphere
        }
        None => {
            println!("atmosphere: the modelled maps' default");
            hassault_native::atmosphere::Atmosphere::GLTF
        }
    }
}

async fn run(path: &str, camera: Camera) {
    // PREVIEW_MAP=hd_mirage renders another modelled map; Dust II is the default.
    let map_name = std::env::var("PREVIEW_MAP").unwrap_or_else(|_| "hd_dust2".to_string());
    let info = MapInfo {
        name: map_name.clone(),
        title: map_name.clone(),
        ssize: 64,
        ..Default::default()
    };
    let mut world = hassault_native::world3d::create_world_3d(info);
    // `PREVIEW_NO_BOUNCE=1`: the map without its baked bounce light, for a
    // before-and-after from the same build.
    if std::env::var("PREVIEW_NO_BOUNCE").is_ok_and(|v| v == "1") {
        world.render_bounce.clear();
    }
    let map_name = map_name.as_str();

    let m3d = world.to_mesh_data();
    println!(
        "loaded map {}: {} collision vertices",
        map_name,
        world.col_vertices.len()
    );

    let verts = mesh_vertices(&m3d);
    println!(
        "generated {} render vertices with PBR attributes",
        verts.len()
    );

    let instance = wgpu::Instance::default();
    let adapter = instance
        .request_adapter(&wgpu::RequestAdapterOptions::default())
        .await
        .expect("GPU adapter");
    println!("adapter: {}", adapter.get_info().name);

    let (device, queue) = adapter
        .request_device(&wgpu::DeviceDescriptor {
            label: Some("map-preview"),
            ..Default::default()
        })
        .await
        .expect("device");

    let camera_layout = hassault_native::atmosphere::camera_layout(&device);
    // The atmosphere the node serves for this map, read from the map's JSON in
    // the backend (the modelled maps' default if it has none): the sun, the
    // hemisphere and the image-based light all come from it, so a preview lit
    // by the default would show a map nobody plays.
    let atmosphere = served_atmosphere(map_name);
    // Seen from the preview's own eye: the physical surfaces' highlights and
    // reflections depend on where the eye is.
    let lights_buffer = {
        use wgpu::util::DeviceExt;
        let lighting = hassault_native::atmosphere::Lighting::new(atmosphere, &[]);
        device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("lights"),
            contents: bytemuck::cast_slice(&[lighting.uniform(camera.eye(), 0, 1.0)]),
            usage: wgpu::BufferUsages::UNIFORM,
        })
    };

    let vp = camera.view_projection(WIDTH, HEIGHT);

    let mut camera_uniform = [0.0f32; 40];
    camera_uniform[0..16].copy_from_slice(vp.as_ref());
    camera_uniform[16] = atmosphere.fog_density;
    camera_uniform[17] = 2.0; // detail (sun + fill + hemisphere)
    camera_uniform[18] = 0.0; // height
    camera_uniform[19] = 1.0; // receives shadow
    camera_uniform[20] = 1.0; // reveal progress (1.0 = fully visible)
    camera_uniform[21] = 0.0;
    camera_uniform[22] = 0.0;
    camera_uniform[23] = 1000.0; // reveal radius
    let identity = Mat4::IDENTITY;
    camera_uniform[24..40].copy_from_slice(identity.as_ref());

    let camera_buffer = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: Some("camera"),
        contents: bytemuck::cast_slice(&camera_uniform),
        usage: wgpu::BufferUsages::UNIFORM,
    });

    let camera_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("camera"),
        layout: &camera_layout,
        entries: &[
            wgpu::BindGroupEntry {
                binding: 0,
                resource: camera_buffer.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 1,
                resource: lights_buffer.as_entire_binding(),
            },
        ],
    });

    let world_buffer = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: Some("world-verts"),
        contents: bytemuck::cast_slice(&verts),
        usage: wgpu::BufferUsages::VERTEX,
    });

    let shadow = hassault_native::shadow::ShadowMap::new(
        &device,
        &queue,
        &world_buffer,
        verts.len() as u32,
        (
            glam::Vec3::new(
                world.bounds.min[0],
                world.bounds.min[1],
                world.bounds.min[2],
            ),
            glam::Vec3::new(
                world.bounds.max[0],
                world.bounds.max[1],
                world.bounds.max[2],
            ),
        ),
        atmosphere.sun_direction(),
        // `PREVIEW_SHADOW=4096` for the High preset's edge; 2048 unset.
        hassault_native::shadow::ShadowQuality {
            size: std::env::var("PREVIEW_SHADOW")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(2048),
            ..Default::default()
        },
    );

    let detail_layout = hassault_native::detail::bind_group_layout(&device);
    let detail_group = hassault_native::detail::bind_group(&device, &queue, &detail_layout);

    let pbr_layout = hassault_native::textures3d::bind_group_layout(&device);
    let (pbr_group, _pbr_texture, mut environment) =
        hassault_native::textures3d::bind_group(&device, &queue, &pbr_layout);
    environment.update(&queue, &atmosphere);

    let world_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("world-pbr"),
        source: wgpu::ShaderSource::Wgsl(
            concat!(
                include_str!("../src/lighting.wgsl.inc"),
                include_str!("../src/shader.wgsl")
            )
            .into(),
        ),
    });

    let world_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("world-layout"),
        bind_group_layouts: &[
            Some(&camera_layout),
            Some(&detail_layout),
            Some(&shadow.layout),
            Some(&pbr_layout),
        ],
        immediate_size: 0,
    });

    let world_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("world-pipeline"),
        layout: Some(&world_layout),
        vertex: wgpu::VertexState {
            module: &world_shader,
            entry_point: Some("vs_main"),
            buffers: &[Some(Vertex::layout())],
            compilation_options: Default::default(),
        },
        fragment: Some(wgpu::FragmentState {
            module: &world_shader,
            entry_point: Some("fs_main"),
            targets: &[Some(wgpu::ColorTargetState {
                format: FORMAT,
                blend: Some(wgpu::BlendState::REPLACE),
                write_mask: wgpu::ColorWrites::ALL,
            })],
            compilation_options: Default::default(),
        }),
        primitive: wgpu::PrimitiveState {
            topology: wgpu::PrimitiveTopology::TriangleList,
            front_face: wgpu::FrontFace::Ccw,
            cull_mode: Some(wgpu::Face::Back),
            ..Default::default()
        },
        depth_stencil: Some(wgpu::DepthStencilState {
            format: DEPTH_FORMAT,
            depth_write_enabled: Some(true),
            depth_compare: Some(wgpu::CompareFunction::Less),
            stencil: wgpu::StencilState::default(),
            bias: wgpu::DepthBiasState::default(),
        }),
        multisample: wgpu::MultisampleState::default(),
        multiview_mask: None,
        cache: None,
    });

    let size = wgpu::Extent3d {
        width: WIDTH,
        height: HEIGHT,
        depth_or_array_layers: 1,
    };

    let color = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("color"),
        size,
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: OUT_FORMAT,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let color_view = color.create_view(&wgpu::TextureViewDescriptor::default());
    let scene_view = device
        .create_texture(&wgpu::TextureDescriptor {
            label: Some("scene"),
            size,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: FORMAT,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        })
        .create_view(&wgpu::TextureViewDescriptor::default());

    let depth = device
        .create_texture(&wgpu::TextureDescriptor {
            label: Some("depth"),
            size,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: DEPTH_FORMAT,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        })
        .create_view(&wgpu::TextureViewDescriptor::default());

    let unpadded = WIDTH * 4;
    let padded = unpadded.div_ceil(256) * 256;
    let readback = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("readback"),
        size: (padded * HEIGHT) as u64,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });

    let mut encoder = device.create_command_encoder(&Default::default());
    {
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("map-render"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &scene_view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color {
                        r: 0.067, // 0x11 / 255
                        g: 0.086, // 0x16 / 255
                        b: 0.121, // 0x1f / 255 - HORIZON sky blue/dark
                        a: 1.0,
                    }),
                    store: wgpu::StoreOp::Store,
                },
            })],
            depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                view: &depth,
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

        pass.set_pipeline(&world_pipeline);
        pass.set_bind_group(0, &camera_group, &[]);
        pass.set_bind_group(1, &detail_group, &[]);
        pass.set_bind_group(2, &shadow.bind_group, &[]);
        pass.set_bind_group(3, &pbr_group, &[]);
        pass.set_vertex_buffer(0, world_buffer.slice(..));
        pass.draw(0..verts.len() as u32, 0..1);
    }

    hassault_native::post::display_with(
        &device,
        &queue,
        &mut encoder,
        &scene_view,
        size.width,
        size.height,
        &color_view,
        OUT_FORMAT,
        preview_look(),
    );
    encoder.copy_texture_to_buffer(
        wgpu::TexelCopyTextureInfo {
            texture: &color,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        wgpu::TexelCopyBufferInfo {
            buffer: &readback,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(padded),
                rows_per_image: Some(HEIGHT),
            },
        },
        size,
    );

    queue.submit([encoder.finish()]);

    let slice = readback.slice(..);
    slice.map_async(wgpu::MapMode::Read, |r| r.expect("map"));
    device
        .poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: None,
        })
        .expect("poll");

    let mapped = slice.get_mapped_range().expect("map range");
    let mut pixels = Vec::with_capacity((unpadded * HEIGHT) as usize);
    for row in 0..HEIGHT {
        let start = (row * padded) as usize;
        pixels.extend_from_slice(&mapped[start..start + unpadded as usize]);
    }
    drop(mapped);
    readback.unmap();

    let file = std::fs::File::create(path).expect("create png");
    let mut encoder = png::Encoder::new(std::io::BufWriter::new(file), WIDTH, HEIGHT);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    encoder
        .write_header()
        .expect("png header")
        .write_image_data(&pixels)
        .expect("png data");

    println!("wrote rendered map to {path} ({}x{})", WIDTH, HEIGHT);
}
