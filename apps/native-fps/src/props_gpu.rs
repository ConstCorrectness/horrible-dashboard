//! The weapon props on the GPU.
//!
//! Modelled on `characters_gpu.rs` and deliberately not merged with it: that one
//! owns a bone storage buffer and a per-actor staging pass for geometry that
//! deforms, and none of it applies to a rifle. What is shared is the part worth
//! sharing — the lighting, through `lighting.wgsl.inc`.
//!
//! **Every prop stays resident, and one of them is current.** It used to be one
//! at a time, on the argument that a re-upload is imperceptible — which was true
//! of the upload and false of everything in front of it: dropping the prop threw
//! away the *parse* too, so switching back to a gun re-decoded its textures
//! (57–110 ms, see `prop::preload`) on the frame thread. Three weapons of
//! vertices and textures is a few megabytes of VRAM to make a weapon switch
//! cost a hash lookup.

use std::collections::HashMap;

use glam::{Mat4, Vec3};
use wgpu::util::DeviceExt;

use crate::character::{MaterialDef, Primitive, SkinVertex, TextureImage};
use crate::prop::{Prop, PropPart, PropVertex};

/// How many separately posed parts a prop may have, body included. Each costs
/// one camera uniform a frame; the butterfly knife, with two handles, needs 3.
pub const MAX_PROP_PARTS: usize = 4;

/// What the view model needs to know about the prop it is holding.
#[derive(Debug, Clone)]
pub struct PropInfo {
    pub bounds: (Vec3, Vec3),
    pub parts: Vec<PropPart>,
    pub markers: Vec<(String, Vec3)>,
}

impl PropVertex {
    pub fn layout() -> wgpu::VertexBufferLayout<'static> {
        const ATTRS: [wgpu::VertexAttribute; 3] = wgpu::vertex_attr_array![
            0 => Float32x3, // position
            1 => Float32x3, // normal
            2 => Float32x2, // uv
        ];
        wgpu::VertexBufferLayout {
            array_stride: std::mem::size_of::<PropVertex>() as wgpu::BufferAddress,
            step_mode: wgpu::VertexStepMode::Vertex,
            attributes: &ATTRS,
        }
    }
}

#[repr(C)]
#[derive(Copy, Clone, bytemuck::Pod, bytemuck::Zeroable)]
struct MaterialUniform {
    base_color: [f32; 4],
    params: [f32; 4],
}

struct Draw {
    first_vertex: u32,
    vertex_count: u32,
    material: usize,
    /// Which camera uniform this draw is posed by: 0 is the body.
    part: usize,
}

/// The first-person hands: one arm's mesh and its materials uploaded once,
/// and only the bones rewritten each frame — `vs_hand` skins them. See
/// `hands.rs` for why.
struct HandsGpu {
    /// One arm, rest pose, with joints and weights.
    vertices: wgpu::Buffer,
    /// Two arms' bone matrices: the right's, then the left's (mirrored).
    bones: wgpu::Buffer,
    bone_group: wgpu::BindGroup,
    bone_count: usize,
    /// One arm's primitives, each drawn with one instance per arm.
    draws: Vec<Draw>,
    materials: Vec<wgpu::BindGroup>,
    /// Arms drawn this frame: 0 hides them, 1 is the right only, 2 both.
    arms: u32,
}

/// One uploaded weapon, ready to draw.
pub struct PropGpu {
    vertices: wgpu::Buffer,
    draws: Vec<Draw>,
    materials: Vec<wgpu::BindGroup>,
    /// Each material's uniform and what the model asked for, so a skin's tint
    /// is the model's own factor times the tint rather than a replacement.
    uniforms: Vec<(wgpu::Buffer, MaterialUniform)>,
    /// The tint written into `uniforms` last; white is the model as authored.
    tint: [f32; 3],
    /// The model's bounds, parts and markers, kept so a swap back can be
    /// re-fitted to the boxes without the parsed `Prop` — which is exactly what
    /// the cache exists to avoid rebuilding.
    info: PropInfo,
}

/// The pipeline and the resident prop.
pub struct Props {
    pipeline: wgpu::RenderPipeline,
    /// The same shading as `pipeline`, skinned in `vs_hand` from a bone buffer.
    hands_pipeline: wgpu::RenderPipeline,
    shader: wgpu::ShaderModule,
    material_layout: wgpu::BindGroupLayout,
    bone_layout: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    /// Every prop that has been uploaded, by weapon id.
    uploaded: HashMap<String, PropGpu>,
    /// Which of them is in the hands, if any.
    current: Option<String>,
    hands: Option<HandsGpu>,
}

impl Props {
    pub fn new(
        device: &wgpu::Device,
        camera_layout: &wgpu::BindGroupLayout,
        format: wgpu::TextureFormat,
        samples: u32,
    ) -> Props {
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("prop-shader"),
            source: wgpu::ShaderSource::Wgsl(
                // The same lighting the world and the operator use. Concatenated
                // rather than imported: WGSL has no `include`.
                concat!(include_str!("lighting.wgsl.inc"), include_str!("prop.wgsl")).into(),
            ),
        });

        let material_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("prop-material-layout"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });

        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("prop-sampler"),
            address_mode_u: wgpu::AddressMode::Repeat,
            address_mode_v: wgpu::AddressMode::Repeat,
            address_mode_w: wgpu::AddressMode::Repeat,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            // Legal only because all three filters above are `Linear` — see
            // `mipmap::ANISOTROPY`.
            anisotropy_clamp: crate::mipmap::ANISOTROPY,
            ..Default::default()
        });

        let bone_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("hands-bone-layout"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Storage { read_only: true },
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });

        let pipeline = build_pipeline(
            device,
            &shader,
            camera_layout,
            &material_layout,
            format,
            samples,
        );
        let hands_pipeline = build_hands_pipeline(
            device,
            &shader,
            camera_layout,
            &material_layout,
            &bone_layout,
            format,
            samples,
        );

        Props {
            pipeline,
            hands_pipeline,
            shader,
            material_layout,
            bone_layout,
            sampler,
            uploaded: HashMap::new(),
            current: None,
            hands: None,
        }
    }

    /// Put an already-uploaded prop in the hands, and report its bounds so the
    /// view model can fit it. `None` leaves the current one alone — the caller
    /// has nothing to draw for this weapon and keeps its boxes.
    pub fn select(&mut self, weapon: &str) -> Option<PropInfo> {
        let info = self.uploaded.get(weapon)?.info.clone();
        self.current = Some(weapon.to_string());
        Some(info)
    }

    /// Wear a skin's tint (`viewmodel::prop_tint`) on an uploaded prop: every
    /// material's base colour becomes the model's own times `tint`. White puts
    /// it back as authored. Written only when it changes, so this is safe to
    /// call every frame.
    pub fn tint(&mut self, queue: &wgpu::Queue, weapon: &str, tint: [f32; 3]) {
        let Some(prop) = self.uploaded.get_mut(weapon) else {
            return;
        };
        if prop.tint == tint {
            return;
        }
        prop.tint = tint;
        for (buffer, authored) in &prop.uniforms {
            let mut uniform = *authored;
            for (c, t) in uniform.base_color.iter_mut().zip(tint) {
                *c *= t;
            }
            queue.write_buffer(buffer, 0, bytemuck::bytes_of(&uniform));
        }
    }

    /// Stop drawing a prop. The boxes take over; **nothing is unloaded**, so
    /// coming back to this weapon costs a lookup.
    pub fn clear(&mut self) {
        self.current = None;
    }

    /// Upload a parsed prop into the cache, without putting it in the hands.
    /// `select` does that, and the two are separate because the props arrive
    /// from the preloader in their own order rather than the order they are
    /// picked up in.
    pub fn set(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, weapon: &str, prop: &Prop) {
        let views: Vec<wgpu::TextureView> = prop
            .textures
            .iter()
            .map(|image| upload_texture(device, queue, image))
            .collect();
        // A material with no base-colour map still has to bind something, and a
        // 1x1 white pixel makes its factor the whole answer rather than needing
        // a second pipeline without a sampler.
        let fallback = upload_texture(
            device,
            queue,
            &TextureImage::single_pixel(255, 255, 255, 255),
        );

        let (materials, uniforms) = prop
            .materials
            .iter()
            .map(|material| self.material_group(device, material, &views, &fallback))
            .map(|(group, buffer, uniform)| (group, (buffer, uniform)))
            .unzip();

        let vertices = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("prop-vertices"),
            contents: bytemuck::cast_slice(&prop.vertices),
            usage: wgpu::BufferUsages::VERTEX,
        });

        let draws = prop
            .primitives
            .iter()
            .enumerate()
            .map(|(i, p)| Draw {
                first_vertex: p.first_vertex,
                vertex_count: p.vertex_count,
                material: p.material,
                // A part past the uniforms there are is drawn with the body:
                // unanimated, but present.
                part: prop
                    .primitive_parts
                    .get(i)
                    .copied()
                    .unwrap_or(0)
                    .min(MAX_PROP_PARTS - 1),
            })
            .collect();

        self.uploaded.insert(
            weapon.to_string(),
            PropGpu {
                vertices,
                draws,
                materials,
                uniforms,
                tint: [1.0; 3],
                info: PropInfo {
                    bounds: prop.bounds(),
                    parts: prop.parts.clone(),
                    markers: prop.markers.clone(),
                },
            },
        );
    }

    /// Upload the hands: one arm's mesh, its materials, and a bone buffer for
    /// two arms. Once — after this only `write_hand_bones` runs, each frame.
    #[allow(clippy::too_many_arguments)]
    pub fn set_hands(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        materials: &[MaterialDef],
        textures: &[TextureImage],
        primitives: &[Primitive],
        vertices: &[SkinVertex],
        bone_count: usize,
    ) {
        let views: Vec<wgpu::TextureView> = textures
            .iter()
            .map(|image| upload_texture(device, queue, image))
            .collect();
        let fallback = upload_texture(
            device,
            queue,
            &TextureImage::single_pixel(255, 255, 255, 255),
        );
        let groups = materials
            .iter()
            .map(|material| self.material_group(device, material, &views, &fallback).0)
            .collect();
        let vertices = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("hands-vertices"),
            contents: bytemuck::cast_slice(vertices),
            usage: wgpu::BufferUsages::VERTEX,
        });
        let bone_count = bone_count.max(1);
        // Sized for exactly two arms: `vs_hand` reads half the bound array as
        // one arm, so a bigger buffer would misplace the left arm's bones.
        let bones = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("hands-bones"),
            size: (2 * bone_count * std::mem::size_of::<Mat4>()) as wgpu::BufferAddress,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let bone_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("hands-bone-group"),
            layout: &self.bone_layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: bones.as_entire_binding(),
            }],
        });
        self.hands = Some(HandsGpu {
            vertices,
            bones,
            bone_group,
            bone_count,
            draws: primitives
                .iter()
                .map(|p| Draw {
                    first_vertex: p.first_vertex,
                    vertex_count: p.vertex_count,
                    material: p.material,
                    part: 0,
                })
                .collect(),
            materials: groups,
            arms: 0,
        });
    }

    pub fn has_hands(&self) -> bool {
        self.hands.is_some()
    }

    /// This frame's arms, as `hands::Arms::pose` wrote them: `arms` arms of
    /// bone matrices, camera space, the left's already mirrored.
    pub fn write_hand_bones(&mut self, queue: &wgpu::Queue, bones: &[Mat4], arms: usize) {
        let Some(hands) = self.hands.as_mut() else {
            return;
        };
        let arms = arms.min(2).min(bones.len() / hands.bone_count);
        if arms > 0 {
            let n = arms * hands.bone_count;
            queue.write_buffer(&hands.bones, 0, bytemuck::cast_slice(&bones[..n]));
        }
        hands.arms = arms as u32;
    }

    /// Stop drawing the hands this frame: dead, stowed, in the menu.
    pub fn hide_hands(&mut self) {
        if let Some(hands) = self.hands.as_mut() {
            hands.arms = 0;
        }
    }

    pub fn hands_visible(&self) -> bool {
        self.hands.as_ref().is_some_and(|h| h.arms > 0)
    }

    /// What `draw_hands` and `draw` will issue together: `(draw calls,
    /// vertices)`. For the frame-cost readout.
    pub fn draw_cost(&self) -> (u32, u64) {
        let mut calls = 0u32;
        let mut verts = 0u64;
        if let Some(hands) = self.hands.as_ref().filter(|h| h.arms > 0) {
            // One instanced call per primitive, drawing every arm.
            for draw in hands
                .draws
                .iter()
                .filter(|d| hands.materials.get(d.material).is_some())
            {
                calls += 1;
                verts += draw.vertex_count as u64 * hands.arms as u64;
            }
        }
        if let Some(prop) = self.current.as_ref().and_then(|id| self.uploaded.get(id)) {
            for draw in prop
                .draws
                .iter()
                .filter(|d| prop.materials.get(d.material).is_some())
            {
                calls += 1;
                verts += draw.vertex_count as u64;
            }
        }
        (calls, verts)
    }

    /// Draw the hands with `camera`, whose pose must be the identity: the
    /// bones already put them in camera space. One call per primitive, with an
    /// instance per arm — `vs_hand` picks the arm's bones by instance.
    pub fn draw_hands(&self, pass: &mut wgpu::RenderPass<'_>, camera: &wgpu::BindGroup) {
        let Some(hands) = self.hands.as_ref().filter(|h| h.arms > 0) else {
            return;
        };
        pass.set_pipeline(&self.hands_pipeline);
        pass.set_bind_group(0, camera, &[]);
        pass.set_bind_group(2, &hands.bone_group, &[]);
        pass.set_vertex_buffer(0, hands.vertices.slice(..));
        for draw in &hands.draws {
            let Some(material) = hands.materials.get(draw.material) else {
                continue;
            };
            pass.set_bind_group(1, material, &[]);
            pass.draw(
                draw.first_vertex..draw.first_vertex + draw.vertex_count,
                0..hands.arms,
            );
        }
    }

    fn material_group(
        &self,
        device: &wgpu::Device,
        material: &MaterialDef,
        views: &[wgpu::TextureView],
        fallback: &wgpu::TextureView,
    ) -> (wgpu::BindGroup, wgpu::Buffer, MaterialUniform) {
        let authored = MaterialUniform {
            base_color: material.base_color_factor.to_array(),
            params: [material.alpha_cutoff, 0.0, 0.0, 0.0],
        };
        let uniform = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("prop-material"),
            contents: bytemuck::cast_slice(&[authored]),
            // Rewritten by `tint`.
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
        });
        let view = material
            .base_color_texture
            .and_then(|i| views.get(i))
            .unwrap_or(fallback);
        let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("prop-material-group"),
            layout: &self.material_layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: uniform.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::Sampler(&self.sampler),
                },
            ],
        });
        (group, uniform, authored)
    }

    /// Rebuild the pipeline for a new sample count or surface format.
    pub fn rebuild(
        &mut self,
        device: &wgpu::Device,
        camera_layout: &wgpu::BindGroupLayout,
        format: wgpu::TextureFormat,
        samples: u32,
    ) {
        self.pipeline = build_pipeline(
            device,
            &self.shader,
            camera_layout,
            &self.material_layout,
            format,
            samples,
        );
        self.hands_pipeline = build_hands_pipeline(
            device,
            &self.shader,
            camera_layout,
            &self.material_layout,
            &self.bone_layout,
            format,
            samples,
        );
    }

    /// Draw the resident prop, if there is one. Returns whether it drew.
    ///
    /// The **camera bind group is the caller's**, and it must be the view
    /// model's: that uniform carries both the weapon's own projection and the
    /// camera-to-world matrix the shader lights by. Handing it the world camera
    /// would draw the weapon somewhere out in the map.
    ///
    /// `cameras[n]` poses part `n`: the body first, then each part in
    /// `PropInfo::parts` order.
    pub fn draw(&self, pass: &mut wgpu::RenderPass<'_>, cameras: &[wgpu::BindGroup]) -> bool {
        let Some(prop) = self.current.as_ref().and_then(|id| self.uploaded.get(id)) else {
            return false;
        };
        if cameras.is_empty() {
            return false;
        }
        pass.set_pipeline(&self.pipeline);
        pass.set_vertex_buffer(0, prop.vertices.slice(..));
        for draw in &prop.draws {
            let Some(material) = prop.materials.get(draw.material) else {
                continue;
            };
            pass.set_bind_group(0, &cameras[draw.part.min(cameras.len() - 1)], &[]);
            pass.set_bind_group(1, material, &[]);
            pass.draw(
                draw.first_vertex..draw.first_vertex + draw.vertex_count,
                0..1,
            );
        }
        true
    }
}

fn upload_texture(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    image: &TextureImage,
) -> wgpu::TextureView {
    let size = wgpu::Extent3d {
        width: image.width.max(1),
        height: image.height.max(1),
        depth_or_array_layers: 1,
    };
    // Use precomputed mip levels when available (computed on the background
    // preloader thread). Fall back to computing here only for textures that
    // arrive without them — the 1×1 fallback, for instance.
    let computed;
    let levels: &[(u32, u32, Vec<u8>)] = if !image.levels.is_empty() {
        &image.levels
    } else {
        computed = crate::mipmap::chain(
            image.rgba.clone(),
            size.width,
            size.height,
            crate::mipmap::Space::Srgb,
        );
        &computed
    };
    let texture = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("prop-texture"),
        size,
        mip_level_count: levels.len() as u32,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        // `Srgb`: the maps are authored in sRGB and the shader relies on the
        // hardware having decoded them. Sampling as linear washes a weapon out
        // to pale grey, which reads as broken lighting rather than a format.
        format: wgpu::TextureFormat::Rgba8UnormSrgb,
        usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
        view_formats: &[],
    });
    for (level, (w, h, pixels)) in levels.iter().enumerate() {
        queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &texture,
                mip_level: level as u32,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            pixels,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(4 * w),
                rows_per_image: Some(*h),
            },
            wgpu::Extent3d {
                width: *w,
                height: *h,
                depth_or_array_layers: 1,
            },
        );
    }
    texture.create_view(&wgpu::TextureViewDescriptor::default())
}

fn build_pipeline(
    device: &wgpu::Device,
    shader: &wgpu::ShaderModule,
    camera_layout: &wgpu::BindGroupLayout,
    material_layout: &wgpu::BindGroupLayout,
    format: wgpu::TextureFormat,
    samples: u32,
) -> wgpu::RenderPipeline {
    let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("prop-pipeline-layout"),
        bind_group_layouts: &[Some(camera_layout), Some(material_layout)],
        immediate_size: 0,
    });
    textured_pipeline(
        device,
        shader,
        &layout,
        "vs_prop",
        PropVertex::layout(),
        format,
        samples,
    )
}

/// The hands: `vs_hand` over the skinned vertex layout, with the bone group.
fn build_hands_pipeline(
    device: &wgpu::Device,
    shader: &wgpu::ShaderModule,
    camera_layout: &wgpu::BindGroupLayout,
    material_layout: &wgpu::BindGroupLayout,
    bone_layout: &wgpu::BindGroupLayout,
    format: wgpu::TextureFormat,
    samples: u32,
) -> wgpu::RenderPipeline {
    let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("hands-pipeline-layout"),
        bind_group_layouts: &[
            Some(camera_layout),
            Some(material_layout),
            Some(bone_layout),
        ],
        immediate_size: 0,
    });
    textured_pipeline(
        device,
        shader,
        &layout,
        "vs_hand",
        SkinVertex::layout(),
        format,
        samples,
    )
}

/// Everything but the vertex stage is the same for the props and the hands:
/// one fragment shader, no culling, depth-tested.
fn textured_pipeline(
    device: &wgpu::Device,
    shader: &wgpu::ShaderModule,
    layout: &wgpu::PipelineLayout,
    vertex_entry: &str,
    vertex_layout: wgpu::VertexBufferLayout<'static>,
    format: wgpu::TextureFormat,
    samples: u32,
) -> wgpu::RenderPipeline {
    device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some(vertex_entry),
        layout: Some(layout),
        vertex: wgpu::VertexState {
            module: shader,
            entry_point: Some(vertex_entry),
            buffers: &[Some(vertex_layout)],
            compilation_options: Default::default(),
        },
        fragment: Some(wgpu::FragmentState {
            module: shader,
            entry_point: Some("fs_prop"),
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
            front_face: wgpu::FrontFace::Ccw,
            // **No culling**, matching the operator and for the same reason:
            // these are scanned and hand-modelled meshes, not a mesher's output,
            // and a single-sided sheet anywhere in one — a sling, a stamped
            // trigger guard — vanishes as the camera crosses its plane. A weapon
            // is a few thousand triangles at arm's length; both sides is nothing.
            cull_mode: None,
            polygon_mode: wgpu::PolygonMode::Fill,
            unclipped_depth: false,
            conservative: false,
        },
        depth_stencil: Some(wgpu::DepthStencilState {
            format: crate::renderer::DEPTH_FORMAT,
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
