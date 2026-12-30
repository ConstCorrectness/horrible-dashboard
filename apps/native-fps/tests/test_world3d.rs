use hassault_native::api::MapInfo;
use hassault_native::physics_rapier::RapierPhysicsWorld;
use hassault_native::world3d::create_procedural_facility_3d;

#[test]
fn test_jump_glb_generation() {
    let info = MapInfo {
        name: "hd_jump".into(),
        title: "Jump Course".into(),
        ssize: 256,
        ..Default::default()
    };

    let world = hassault_native::world3d::create_world_3d(info);
    assert!(world.triangles > 0, "should produce triangles");
    assert_eq!(world.render_positions.len(), world.triangles * 9);
    assert_eq!(world.render_normals.len(), world.triangles * 9);
    assert_eq!(world.render_colors.len(), world.triangles * 9);
    assert!(!world.col_vertices.is_empty(), "must have collision vertices");
    assert_eq!(world.waterlevel, 2.0, "must load real hd_jump waterlevel");
    assert_eq!(world.bounds.extent, 224.0, "must load real hd_jump bounds");
    assert!(world.spawns.len() >= 14, "must load all hd_jump spawns");
}

#[test]
fn test_facility_3d_generation() {
    let info = MapInfo {
        name: "hd_facility".into(),
        title: "Deadzone Facility".into(),
        ssize: 64,
        ..Default::default()
    };

    let world = create_procedural_facility_3d(info);

    assert!(world.triangles > 0, "should produce triangles");
    assert_eq!(world.render_positions.len(), world.triangles * 9);
    assert_eq!(world.render_normals.len(), world.triangles * 9);
    assert_eq!(world.render_colors.len(), world.triangles * 9);

    assert!(!world.spawns.is_empty(), "must have spawns");
    assert!(
        world.spawns.iter().any(|s| s.team == 0),
        "must have CLA spawns"
    );
    assert!(
        world.spawns.iter().any(|s| s.team == 1),
        "must have RVSF spawns"
    );

    assert!(!world.items.is_empty(), "must have pickups");
    assert_eq!(world.waterlevel, -3.5);

    // Verify Rapier world can load the facility's collision geometry
    let physics = RapierPhysicsWorld::new(&world.col_vertices, &world.col_indices);
    let (hit, dist, _) = physics.cast_ray([32.0, 32.0, 10.0], [0.0, 0.0, -1.0], 20.0);
    assert!(
        hit,
        "ray downwards from center catwalk should hit collision mesh"
    );
    assert!(dist < 20.0);
}

#[test]
fn test_facility_glb_generation() {
    let info = MapInfo {
        name: "hd_facility".into(),
        title: "Deadzone Facility (GLB)".into(),
        ssize: 64,
        ..Default::default()
    };

    let world = hassault_native::world3d::create_world_3d(info);

    assert!(world.triangles > 0, "should produce triangles");
    assert_eq!(world.render_positions.len(), world.triangles * 9);
    assert_eq!(world.render_normals.len(), world.triangles * 9);
    assert_eq!(world.render_colors.len(), world.triangles * 9);

    assert_eq!(world.spawns.len(), 8, "must have 8 spawns");
    assert_eq!(
        world.spawns.iter().filter(|s| s.team == 0).count(),
        4,
        "must have 4 CLA spawns"
    );
    assert_eq!(
        world.spawns.iter().filter(|s| s.team == 1).count(),
        4,
        "must have 4 RVSF spawns"
    );

    assert_eq!(world.items.len(), 6, "must have 6 pickups");
    assert_eq!(world.waterlevel, -10.5);

    // Verify Rapier collision
    let physics = RapierPhysicsWorld::new(&world.col_vertices, &world.col_indices);
    // Ray down to catwalk deck
    let (hit_catwalk, dist_catwalk, _) =
        physics.cast_ray([96.0, 96.0, 30.0], [0.0, 0.0, -1.0], 60.0);
    assert!(
        hit_catwalk,
        "ray downwards onto center catwalk should hit collision mesh"
    );
    assert!(
        (dist_catwalk - 12.0).abs() < 0.75,
        "distance to catwalk at z=18 should be ~12.0, was {}",
        dist_catwalk
    );

    // Ray down onto West laboratory ground floor
    let (hit_floor, dist_floor, _) = physics.cast_ray([30.0, 96.0, 15.0], [0.0, 0.0, -1.0], 30.0);
    assert!(
        hit_floor,
        "ray downwards onto ground floor should hit floor at z=0"
    );
    assert!(
        (dist_floor - 15.0).abs() < 0.75,
        "distance to ground floor at z=0 should be ~15.0, was {}",
        dist_floor
    );
}

#[test]
fn test_junk_flea_3d_generation() {
    let info = MapInfo {
        name: "hd_junkflea".into(),
        title: "Junk Flea (Combat Arms)".into(),
        ssize: 64,
        ..Default::default()
    };

    let world = hassault_native::world3d::create_world_3d(info);

    assert!(world.triangles > 0, "should produce triangles");
    assert_eq!(world.render_positions.len(), world.triangles * 9);
    assert_eq!(world.render_normals.len(), world.triangles * 9);
    assert_eq!(world.render_colors.len(), world.triangles * 9);

    assert_eq!(world.spawns.len(), 8, "must have 8 spawns");
    assert_eq!(
        world.spawns.iter().filter(|s| s.team == 0).count(),
        4,
        "must have 4 CLA spawns"
    );
    assert_eq!(
        world.spawns.iter().filter(|s| s.team == 1).count(),
        4,
        "must have 4 RVSF spawns"
    );

    assert_eq!(world.items.len(), 10, "must have 10 pickups");
    assert_eq!(world.waterlevel, -15.0);

    // Verify Rapier collision
    let physics = RapierPhysicsWorld::new(&world.col_vertices, &world.col_indices);
    // Ray down to catwalk
    let (hit, dist, _) = physics.cast_ray([96.0, 96.0, 30.0], [0.0, 0.0, -1.0], 60.0);
    assert!(hit, "ray downwards from catwalk should hit collision mesh");
    assert!(dist < 30.0);

    // Ray down into subterranean trench at x=19, y=32
    let (hit_trench, dist_trench, _) = physics.cast_ray([57.0, 96.0, 15.0], [0.0, 0.0, -1.0], 60.0);
    assert!(
        hit_trench,
        "ray into trench should hit trench floor at z=-2"
    );
    // ray started at z=15, hits at z=-6 -> distance is ~21.0
    assert!(
        (dist_trench - 21.0).abs() < 0.3,
        "distance to trench floor should be ~21.0, was {}",
        dist_trench
    );
}

#[test]
fn test_bank_3d_generation() {
    let info = MapInfo {
        name: "hd_bank".into(),
        title: "The Bank".into(),
        ssize: 64,
        ..Default::default()
    };

    let world = hassault_native::world3d::create_world_3d(info);

    assert!(world.triangles > 0, "should produce triangles");
    assert_eq!(world.render_positions.len(), world.triangles * 9);
    assert_eq!(world.render_normals.len(), world.triangles * 9);
    assert_eq!(world.render_colors.len(), world.triangles * 9);

    assert_eq!(world.spawns.len(), 8, "must have 8 spawns");
    assert_eq!(
        world.spawns.iter().filter(|s| s.team == 0).count(),
        4,
        "must have 4 CLA spawns"
    );
    assert_eq!(
        world.spawns.iter().filter(|s| s.team == 1).count(),
        4,
        "must have 4 RVSF spawns"
    );

    assert_eq!(world.items.len(), 10, "must have 10 pickups");
    assert_eq!(world.waterlevel, -100.0);

    // Verify Rapier collision
    let physics = RapierPhysicsWorld::new(&world.col_vertices, &world.col_indices);

    // Ray down onto street, west of the SWAT van (parked out in the street now)
    let (hit_street, dist_street, _) = physics.cast_ray([30.0, 24.0, 15.0], [0.0, 0.0, -1.0], 30.0);
    assert!(
        hit_street,
        "ray downwards onto street should hit floor at z=0"
    );
    assert!((dist_street - 15.0).abs() < 0.6);

    // Ray down onto SWAT van roof (z = 8.4), clear of the turret hatch that sits on it
    let (hit_van, dist_van, _) = physics.cast_ray([56.0, 40.0, 15.0], [0.0, 0.0, -1.0], 30.0);
    assert!(
        hit_van,
        "ray downwards onto SWAT van roof should hit at z=2.8"
    );
    assert!((dist_van - 6.6).abs() < 0.6);

    // Ray down onto entrance stone canopy (z = 4.8)
    let (hit_canopy, dist_canopy, _) = physics.cast_ray([90.0, 51.0, 21.0], [0.0, 0.0, -1.0], 30.0);
    assert!(
        hit_canopy,
        "ray downwards onto entrance canopy should hit at z=4.8"
    );
    assert!((dist_canopy - 6.6).abs() < 0.6);

    // Ray down onto West Balcony mezzanine (z = 5.0)
    let (hit_mezz, dist_mezz, _) = physics.cast_ray([48.0, 120.0, 24.0], [0.0, 0.0, -1.0], 30.0);
    assert!(
        hit_mezz,
        "ray downwards onto West Balcony should hit at z=5.0"
    );
    assert!((dist_mezz - 9.0).abs() < 0.6);

    // Ray down inside The Vault onto gold bullion pallets (z = 1.8)
    let (hit_vault, dist_vault, _) = physics.cast_ray([135.0, 162.0, 15.0], [0.0, 0.0, -1.0], 30.0);
    assert!(
        hit_vault,
        "ray downwards inside vault should hit gold pallets at z=1.8"
    );
    assert!((dist_vault - 9.6).abs() < 0.6);
}

#[test]
fn test_assault_3d_generation() {
    let info = MapInfo {
        name: "hd_assault".into(),
        title: "Assault".into(),
        ssize: 64,
        ..Default::default()
    };

    let world = hassault_native::world3d::create_world_3d(info);
    println!("Loaded assault triangles: {}", world.triangles);

    assert!(world.triangles > 0, "should produce triangles");
    assert_eq!(world.render_positions.len(), world.triangles * 9);
    assert_eq!(world.render_normals.len(), world.triangles * 9);
    assert_eq!(world.render_colors.len(), world.triangles * 9);

    assert_eq!(world.spawns.len(), 8, "must have 8 spawns");
    assert_eq!(
        world.spawns.iter().filter(|s| s.team == 0).count(),
        4,
        "must have 4 CT spawns"
    );
    assert_eq!(
        world.spawns.iter().filter(|s| s.team == 1).count(),
        4,
        "must have 4 T spawns"
    );

    assert_eq!(world.items.len(), 10, "must have 10 pickups");
    assert_eq!(world.waterlevel, -100.0);

    // Verify Rapier 3D collision (1:1 human metric scale on 56m layout)
    let physics = RapierPhysicsWorld::new(&world.col_vertices, &world.col_indices);

    // Ray down onto street (z = 0.0) away from SWAT van
    let (hit_street, dist_street, _) = physics.cast_ray([30.0, 42.0, 15.0], [0.0, 0.0, -1.0], 30.0);
    assert!(
        hit_street,
        "ray downwards onto street should hit floor at z=0"
    );
    assert!(
        (dist_street - 15.0).abs() < 0.6,
        "dist_street was {}",
        dist_street
    );

    // Ray down onto Highway Bridge Deck (z = 7.5) away from piers
    let (hit_bridge, dist_bridge, _) = physics.cast_ray([54.0, 18.0, 30.0], [0.0, 0.0, -1.0], 30.0);
    assert!(
        hit_bridge,
        "ray downwards onto highway bridge deck should hit at z=7.5"
    );
    assert!(
        (dist_bridge - 7.5).abs() < 0.6,
        "dist_bridge was {}",
        dist_bridge
    );

    // Ray down under the highway bridge onto the sidewalk (z = 0.18)
    let (hit_under_bridge, dist_under, _) =
        physics.cast_ray([54.0, 18.0, 12.0], [0.0, 0.0, -1.0], 30.0);
    assert!(
        hit_under_bridge,
        "ray downwards under bridge should hit sidewalk at z=0.18"
    );
    assert!(
        (dist_under - 11.46).abs() < 0.6,
        "dist_under was {}",
        dist_under
    );

    // Ray down onto Warehouse Rooftop (z = 9.0)
    let (hit_roof, dist_roof, _) = physics.cast_ray([75.0, 105.0, 36.0], [0.0, 0.0, -1.0], 30.0);
    assert!(
        hit_roof,
        "ray downwards onto warehouse roof should hit at z=9.0"
    );
    assert!((dist_roof - 9.0).abs() < 0.6, "dist_roof was {}", dist_roof);

    // Ray down onto Elevated Catwalk (z = 4.2)
    let (hit_catwalk, dist_catwalk, _) =
        physics.cast_ray([31.5, 120.0, 18.0], [0.0, 0.0, -1.0], 30.0);
    assert!(
        hit_catwalk,
        "ray downwards onto elevated catwalk should hit at z=4.2"
    );
    assert!(
        (dist_catwalk - 5.4).abs() < 0.6,
        "dist_catwalk was {}",
        dist_catwalk
    );

    // Ray down under the Catwalk onto the ground floor (z = 0.0)
    let (hit_under_catwalk, dist_under_catwalk, _) =
        physics.cast_ray([31.5, 120.0, 9.0], [0.0, 0.0, -1.0], 30.0);
    assert!(
        hit_under_catwalk,
        "ray downwards under catwalk should hit ground at z=0.0"
    );
    assert!(
        (dist_under_catwalk - 9.0).abs() < 0.6,
        "dist_under_catwalk was {}",
        dist_under_catwalk
    );

    // Ray down onto Hostage Office 2nd floor (z = 4.2)
    let (hit_office, dist_office, _) =
        physics.cast_ray([108.0, 144.0, 18.0], [0.0, 0.0, -1.0], 30.0);
    assert!(
        hit_office,
        "ray downwards onto hostage office floor should hit at z=4.2"
    );
    assert!(
        (dist_office - 5.4).abs() < 0.6,
        "dist_office was {}",
        dist_office
    );
}

#[test]
fn test_office_3d_generation() {
    let info = MapInfo {
        name: "hd_office".into(),
        title: "Corporate Office".into(),
        ssize: 64,
        ..Default::default()
    };

    let world = hassault_native::world3d::create_procedural_office_3d(info);

    assert!(world.triangles > 0, "should produce triangles");
    assert_eq!(world.render_positions.len(), world.triangles * 9);
    assert_eq!(world.render_normals.len(), world.triangles * 9);
    assert_eq!(world.render_colors.len(), world.triangles * 9);

    assert_eq!(world.spawns.len(), 8, "must have 8 spawns");
    assert_eq!(
        world.spawns.iter().filter(|s| s.team == 0).count(),
        4,
        "must have 4 CLA spawns"
    );
    assert_eq!(
        world.spawns.iter().filter(|s| s.team == 1).count(),
        4,
        "must have 4 RVSF spawns"
    );

    assert_eq!(world.items.len(), 10, "must have 10 pickups");
    assert_eq!(world.waterlevel, -100.0);

    // Verify Rapier physics
    let physics = RapierPhysicsWorld::new(&world.col_vertices, &world.col_indices);

    // Ray down onto Reception lobby floor (z = 0.0)
    let (hit_lobby, dist_lobby, _) = physics.cast_ray([20.0, 20.0, 5.0], [0.0, 0.0, -1.0], 10.0);
    assert!(
        hit_lobby,
        "ray downwards onto lobby should hit floor at z=0"
    );
    assert!(
        (dist_lobby - 5.0).abs() < 0.2,
        "dist_lobby was {}",
        dist_lobby
    );

    // Ray down onto Datacenter raised floor (z = 0.15)
    let (hit_datacenter, dist_dc, _) = physics.cast_ray([15.0, 15.0, 5.0], [0.0, 0.0, -1.0], 10.0);
    assert!(
        hit_datacenter,
        "ray downwards onto datacenter floor should hit at z=0.15"
    );
    assert!((dist_dc - 4.85).abs() < 0.2, "dist_dc was {}", dist_dc);
}

#[test]
fn test_office_glb_generation() {
    let info = MapInfo {
        name: "hd_office".into(),
        title: "Corporate Office (GLB)".into(),
        ssize: 64,
        ..Default::default()
    };

    let world = hassault_native::world3d::create_world_3d(info);

    assert!(world.triangles > 0, "should produce triangles");
    assert_eq!(world.render_positions.len(), world.triangles * 9);
    assert_eq!(world.render_normals.len(), world.triangles * 9);
    assert_eq!(world.render_colors.len(), world.triangles * 9);

    assert_eq!(world.spawns.len(), 8, "must have 8 spawns");
    assert_eq!(world.items.len(), 10, "must have 10 pickups");

    let physics = RapierPhysicsWorld::new(&world.col_vertices, &world.col_indices);
    // Ray down to floor at office center
    let (hit, dist, _) = physics.cast_ray([96.0, 96.0, 5.0], [0.0, 0.0, -1.0], 10.0);
    assert!(hit, "ray downwards should hit office collision mesh");
    assert!(dist <= 6.0, "dist was {}", dist);
}

#[test]
fn test_dust2_3d_generation() {
    let info = MapInfo {
        name: "hd_dust2".into(),
        title: "Desert Citadel II (Dust II)".into(),
        ssize: 64,
        ..Default::default()
    };

    let world = hassault_native::world3d::create_procedural_dust2_3d(info);

    assert!(world.triangles > 0, "should produce triangles");
    assert_eq!(world.render_positions.len(), world.triangles * 9);
    assert_eq!(world.render_normals.len(), world.triangles * 9);
    assert_eq!(world.render_colors.len(), world.triangles * 9);

    assert_eq!(world.spawns.len(), 8, "must have 8 spawns");
    assert_eq!(
        world.spawns.iter().filter(|s| s.team == 0).count(),
        4,
        "must have 4 CT spawns"
    );
    assert_eq!(
        world.spawns.iter().filter(|s| s.team == 1).count(),
        4,
        "must have 4 T spawns"
    );

    assert_eq!(world.items.len(), 10, "must have 10 pickups");
    assert_eq!(world.waterlevel, -100.0);

    let physics = RapierPhysicsWorld::new(&world.col_vertices, &world.col_indices);

    // Ray down onto Site A elevated plateau (z = 1.2m)
    let (hit_a, dist_a, _) = physics.cast_ray([50.0, 55.0, 5.0], [0.0, 0.0, -1.0], 10.0);
    assert!(
        hit_a,
        "ray downwards onto Site A should hit plateau at z=1.2"
    );
    assert!((dist_a - 3.8).abs() < 0.2, "dist_a was {}", dist_a);

    // Ray down onto Catwalk (z = 2.4m)
    let (hit_catwalk, dist_catwalk, _) =
        physics.cast_ray([38.0, 45.0, 5.0], [0.0, 0.0, -1.0], 10.0);
    assert!(
        hit_catwalk,
        "ray downwards onto Catwalk should hit walkway at z=2.4"
    );
    assert!(
        (dist_catwalk - 2.6).abs() < 0.2,
        "dist_catwalk was {}",
        dist_catwalk
    );

    // Ray down onto Mid ground (z = 0.0m)
    let (hit_mid, dist_mid, _) = physics.cast_ray([30.0, 25.0, 5.0], [0.0, 0.0, -1.0], 10.0);
    assert!(hit_mid, "ray downwards onto Mid should hit ground at z=0");
    assert!((dist_mid - 5.0).abs() < 0.2, "dist_mid was {}", dist_mid);
}

#[test]
fn test_dust2_glb_generation() {
    let info = MapInfo {
        name: "hd_dust2".into(),
        title: "Desert Citadel II (Dust II GLB)".into(),
        ssize: 64,
        ..Default::default()
    };

    let world = hassault_native::world3d::create_world_3d(info);

    assert!(world.triangles > 0, "should produce triangles");
    assert_eq!(world.render_positions.len(), world.triangles * 9);
    assert_eq!(world.render_normals.len(), world.triangles * 9);
    assert_eq!(world.render_colors.len(), world.triangles * 9);

    assert_eq!(world.spawns.len(), 8, "must have 8 spawns");
    assert_eq!(world.items.len(), 15, "must have 15 pickups");

    let physics = RapierPhysicsWorld::new(&world.col_vertices, &world.col_indices);
    // Ray down to floor
    let (hit, dist, _) = physics.cast_ray([105.0, 105.0, 18.0], [0.0, 0.0, -1.0], 30.0);
    assert!(hit, "ray downwards should hit dust2 GLB collision mesh");
    assert!(dist <= 21.0, "dist was {}", dist);
}

#[test]
fn test_inferno_3d_generation() {
    let info = MapInfo {
        name: "hd_inferno".into(),
        title: "Tuscan Village (Inferno)".into(),
        ssize: 64,
        ..Default::default()
    };

    let world = hassault_native::world3d::create_procedural_inferno_3d(info);

    assert!(world.triangles > 0, "should produce triangles");
    assert_eq!(world.render_positions.len(), world.triangles * 9);
    assert_eq!(world.render_normals.len(), world.triangles * 9);
    assert_eq!(world.render_colors.len(), world.triangles * 9);

    assert_eq!(world.spawns.len(), 8, "must have 8 spawns");
    assert_eq!(
        world.spawns.iter().filter(|s| s.team == 0).count(),
        4,
        "must have 4 CT spawns"
    );
    assert_eq!(
        world.spawns.iter().filter(|s| s.team == 1).count(),
        4,
        "must have 4 T spawns"
    );

    assert_eq!(world.items.len(), 10, "must have 10 pickups");
    assert_eq!(world.waterlevel, -100.0);

    let physics = RapierPhysicsWorld::new(&world.col_vertices, &world.col_indices);

    // Ray down onto ground (z = 0.0m)
    let (hit_ground, dist_ground, _) = physics.cast_ray([30.0, 20.0, 5.0], [0.0, 0.0, -1.0], 10.0);
    assert!(
        hit_ground,
        "ray downwards onto cobblestone ground should hit at z=0"
    );
    assert!(
        (dist_ground - 5.0).abs() < 0.2,
        "dist_ground was {}",
        dist_ground
    );

    // Ray down onto Apartments 2nd floor slab (z = 2.8m)
    let (hit_apts, dist_apts, _) = physics.cast_ray([40.0, 39.0, 5.0], [0.0, 0.0, -1.0], 10.0);
    assert!(
        hit_apts,
        "ray downwards onto Apartments slab should hit at z=2.8"
    );
    assert!((dist_apts - 2.2).abs() < 0.2, "dist_apts was {}", dist_apts);
}

#[test]
fn test_inferno_glb_generation() {
    let info = MapInfo {
        name: "hd_inferno".into(),
        title: "Tuscan Village (Inferno GLB)".into(),
        ssize: 64,
        ..Default::default()
    };

    let world = hassault_native::world3d::create_world_3d(info);

    assert!(world.triangles > 0, "should produce triangles");
    assert_eq!(world.render_positions.len(), world.triangles * 9);
    assert_eq!(world.render_normals.len(), world.triangles * 9);
    assert_eq!(world.render_colors.len(), world.triangles * 9);

    assert_eq!(world.spawns.len(), 8, "must have 8 spawns");
    assert_eq!(world.items.len(), 10, "must have 10 pickups");

    let physics = RapierPhysicsWorld::new(&world.col_vertices, &world.col_indices);
    // Ray down to terrain floor
    let (hit, dist, _) = physics.cast_ray([105.0, 105.0, 18.0], [0.0, 0.0, -1.0], 30.0);
    assert!(hit, "ray downwards should hit inferno GLB collision mesh");
    assert!(dist <= 21.0, "dist was {}", dist);
}

#[test]
fn test_mirage_3d_generation() {
    let info = MapInfo {
        name: "hd_mirage".into(),
        title: "Middle East Arena (Mirage)".into(),
        ssize: 64,
        ..Default::default()
    };

    let world = hassault_native::world3d::create_procedural_mirage_3d(info);

    assert!(world.triangles > 0, "should produce triangles");
    assert_eq!(world.render_positions.len(), world.triangles * 9);
    assert_eq!(world.render_normals.len(), world.triangles * 9);
    assert_eq!(world.render_colors.len(), world.triangles * 9);

    assert_eq!(world.spawns.len(), 8, "must have 8 spawns");
    assert_eq!(
        world.spawns.iter().filter(|s| s.team == 0).count(),
        4,
        "must have 4 CT spawns"
    );
    assert_eq!(
        world.spawns.iter().filter(|s| s.team == 1).count(),
        4,
        "must have 4 T spawns"
    );

    assert_eq!(world.items.len(), 10, "must have 10 pickups");
    assert_eq!(world.waterlevel, -100.0);

    let physics = RapierPhysicsWorld::new(&world.col_vertices, &world.col_indices);

    // Ray down onto sand ground (z = 0.0m)
    let (hit_ground, dist_ground, _) = physics.cast_ray([30.0, 20.0, 5.0], [0.0, 0.0, -1.0], 10.0);
    assert!(hit_ground, "ray downwards onto ground should hit at z=0");
    assert!(
        (dist_ground - 5.0).abs() < 0.2,
        "dist_ground was {}",
        dist_ground
    );

    // Ray down onto Palace Balcony slab (z = 2.8m)
    let (hit_palace, dist_palace, _) = physics.cast_ray([48.0, 38.0, 5.0], [0.0, 0.0, -1.0], 10.0);
    assert!(
        hit_palace,
        "ray downwards onto Palace Balcony slab should hit at z=2.8"
    );
    assert!(
        (dist_palace - 2.2).abs() < 0.2,
        "dist_palace was {}",
        dist_palace
    );

    // Ray down onto Sniper Nest Window Room floor (z = 2.4m)
    let (hit_nest, dist_nest, _) = physics.cast_ray([34.0, 50.0, 5.0], [0.0, 0.0, -1.0], 10.0);
    assert!(
        hit_nest,
        "ray downwards onto Sniper Nest floor should hit at z=2.4"
    );
    assert!((dist_nest - 2.6).abs() < 0.2, "dist_nest was {}", dist_nest);
}

#[test]
fn test_mirage_glb_generation() {
    let info = MapInfo {
        name: "hd_mirage".into(),
        title: "Middle East Arena (Mirage GLB)".into(),
        ssize: 64,
        ..Default::default()
    };

    let world = hassault_native::world3d::create_world_3d(info);

    assert!(world.triangles > 0, "should produce triangles");
    assert_eq!(world.render_positions.len(), world.triangles * 9);
    assert_eq!(world.render_normals.len(), world.triangles * 9);
    assert_eq!(world.render_colors.len(), world.triangles * 9);

    assert_eq!(world.spawns.len(), 8, "must have 8 spawns");
    assert_eq!(world.items.len(), 10, "must have 10 pickups");

    let physics = RapierPhysicsWorld::new(&world.col_vertices, &world.col_indices);
    // Ray down to terrain floor
    let (hit, dist, _) = physics.cast_ray([105.0, 105.0, 18.0], [0.0, 0.0, -1.0], 30.0);
    assert!(hit, "ray downwards should hit mirage GLB collision mesh");
    assert!(dist <= 21.0, "dist was {}", dist);
}

#[test]
fn test_nuke_3d_generation() {
    let info = MapInfo {
        name: "hd_nuke".into(),
        title: "Nuclear Facility (Nuke)".into(),
        ssize: 64,
        ..Default::default()
    };

    let world = hassault_native::world3d::create_procedural_nuke_3d(info);

    assert!(world.triangles > 0, "should produce triangles");
    assert_eq!(world.render_positions.len(), world.triangles * 9);
    assert_eq!(world.render_normals.len(), world.triangles * 9);
    assert_eq!(world.render_colors.len(), world.triangles * 9);

    assert_eq!(world.spawns.len(), 8, "must have 8 spawns");
    assert_eq!(
        world.spawns.iter().filter(|s| s.team == 0).count(),
        4,
        "must have 4 CT spawns"
    );
    assert_eq!(
        world.spawns.iter().filter(|s| s.team == 1).count(),
        4,
        "must have 4 T spawns"
    );

    assert_eq!(world.items.len(), 10, "must have 10 pickups");
    assert_eq!(world.waterlevel, -100.0);

    let physics = RapierPhysicsWorld::new(&world.col_vertices, &world.col_indices);

    // Ray down onto outside ground (z = 0.0m)
    let (hit_ground, dist_ground, _) = physics.cast_ray([10.0, 10.0, 5.0], [0.0, 0.0, -1.0], 10.0);
    assert!(hit_ground, "ray downwards onto ground should hit at z=0");
    assert!(
        (dist_ground - 5.0).abs() < 0.2,
        "dist_ground was {}",
        dist_ground
    );

    // Ray down onto Site A Hut roof (z = 3.0m)
    let (hit_hut, dist_hut, _) = physics.cast_ray([26.0, 36.0, 5.0], [0.0, 0.0, -1.0], 10.0);
    assert!(hit_hut, "ray downwards onto Hut roof should hit at z=3.0");
    assert!((dist_hut - 2.0).abs() < 0.2, "dist_hut was {}", dist_hut);

    // Ray down onto Site A Rafters / Catwalks (z = 3.8m)
    let (hit_rafters, dist_rafters, _) =
        physics.cast_ray([48.0, 40.0, 6.0], [0.0, 0.0, -1.0], 10.0);
    assert!(
        hit_rafters,
        "ray downwards onto Rafters should hit at z=3.8"
    );
    assert!(
        (dist_rafters - 2.2).abs() < 0.2,
        "dist_rafters was {}",
        dist_rafters
    );

    // Ray down onto Site B Subterranean pit floor (z = -4.5m)
    let (hit_b_floor, dist_b_floor, _) =
        physics.cast_ray([30.0, 30.0, 0.0], [0.0, 0.0, -1.0], 10.0);
    assert!(
        hit_b_floor,
        "ray downwards onto Site B floor should hit at z=-4.5"
    );
    assert!(
        (dist_b_floor - 4.5).abs() < 0.2,
        "dist_b_floor was {}",
        dist_b_floor
    );
}

#[test]
fn test_nuke_glb_generation() {
    let info = MapInfo {
        name: "hd_nuke".into(),
        title: "Nuclear Facility (Nuke GLB)".into(),
        ssize: 64,
        ..Default::default()
    };

    let world = hassault_native::world3d::create_world_3d(info);

    assert!(world.triangles > 0, "should produce triangles");
    assert_eq!(world.render_positions.len(), world.triangles * 9);
    assert_eq!(world.render_normals.len(), world.triangles * 9);
    assert_eq!(world.render_colors.len(), world.triangles * 9);

    assert_eq!(world.spawns.len(), 8, "must have 8 spawns");
    assert_eq!(world.items.len(), 10, "must have 10 pickups");

    let physics = RapierPhysicsWorld::new(&world.col_vertices, &world.col_indices);
    // Ray down to terrain floor
    let (hit, dist, _) = physics.cast_ray([105.0, 105.0, 18.0], [0.0, 0.0, -1.0], 45.0);
    assert!(hit, "ray downwards should hit nuke GLB collision mesh");
    assert!(dist <= 36.0, "dist was {}", dist);
}

/// The baked bounce light (`tools/blender/bake_bounce.py`) reaches the world
/// vertices decoded, one value per render vertex, beside the AO. What it should
/// be is pinned on the GLB itself (`map-geometry.test.ts`); this is that the
/// loader reads it rather than leaving the attribute in the file.
#[test]
fn modelled_maps_carry_their_baked_bounce_to_every_render_vertex() {
    use hassault_native::world3d::{load_bank_glb, load_dust2_glb, read_bounce, BounceEncoding};
    assert_eq!(read_bounce(b"not a glb"), None);
    let encoding = read_bounce(&std::fs::read("../../apps/web/public/hd_dust2.glb").unwrap());
    assert_eq!(encoding, Some(BounceEncoding { scale: 4.0 }));
    for (name, load) in [
        (
            "hd_dust2",
            load_dust2_glb as fn(MapInfo) -> Result<_, String>,
        ),
        ("hd_bank", load_bank_glb),
    ] {
        let info = MapInfo {
            name: name.into(),
            ssize: 128,
            ..Default::default()
        };
        let world = load(info).unwrap();
        let vertices = world.render_positions.len() / 3;
        assert_eq!(
            world.render_bounce.len(),
            vertices,
            "{name}: bounce is not per vertex"
        );
        let lit = world
            .render_bounce
            .iter()
            .filter(|b| b.iter().any(|&c| c > 0.0))
            .count();
        let most = world
            .render_bounce
            .iter()
            .flatten()
            .fold(0.0f32, |a, &b| a.max(b));
        assert!(
            lit * 10 > vertices,
            "{name}: {lit} of {vertices} vertices gather bounce"
        );
        assert!(
            most <= 4.0 + 1e-4,
            "{name}: {most} is past the encoding's scale"
        );
        let mesh = world.to_mesh_data();
        assert_eq!(mesh.bounce.len(), vertices);
    }
}
