import * as THREE from "https://unpkg.com/three@0.160.0/build/three.module.js";

const canvas = document.getElementById("game");

// UI hooks
const fpsEl = document.getElementById("fps");
const posEl = document.getElementById("pos");
const timeEl = document.getElementById("time");
const selectedBlockEl = document.getElementById("selectedBlock");

const inventoryPanel = document.getElementById("inventory");
const settingsPanel = document.getElementById("settings");
const invGrid = document.getElementById("invGrid");

const invCloseBtn = document.getElementById("invClose");
const settingsCloseBtn = document.getElementById("settingsClose");

const settingRenderDistance = document.getElementById("settingRenderDistance");
const settingRenderDistanceVal = document.getElementById("settingRenderDistanceVal");
const settingShadows = document.getElementById("settingShadows");
const settingDayNight = document.getElementById("settingDayNight");
const settingDifficulty = document.getElementById("settingDifficulty");
const settingTextures = document.getElementById("settingTextures");
const settingEntities = document.getElementById("settingEntities");
const resetWorldBtn = document.getElementById("resetWorld");

// =========================
// Utilities
// =========================
function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
}

function mod(n, m) {
    return ((n % m) + m) % m;
}

// Deterministic hash for noise
function hash2(x, z, seed) {
    // integer hashing (fast-ish)
    let h = x * 374761393 + z * 668265263 + seed * 2147483647;
    h = (h ^ (h >> 13)) * 1274126177;
    h = h ^ (h >> 16);
    return (h >>> 0) / 4294967295;
}

// Smooth value noise
function valueNoise2(x, z, seed) {
    const x0 = Math.floor(x);
    const z0 = Math.floor(z);
    const xf = x - x0;
    const zf = z - z0;

    const u = xf * xf * (3 - 2 * xf);
    const v = zf * zf * (3 - 2 * zf);

    const a = hash2(x0, z0, seed);
    const b = hash2(x0 + 1, z0, seed);
    const c = hash2(x0, z0 + 1, seed);
    const d = hash2(x0 + 1, z0 + 1, seed);

    const lerp1 = a + (b - a) * u;
    const lerp2 = c + (d - c) * u;
    return lerp1 + (lerp2 - lerp1) * v;
}

// Fractal noise "Perlin-like" (value noise summed)
function fbm2(x, z, seed, octaves, lacunarity, gain) {
    let amp = 1;
    let freq = 1;
    let sum = 0;
    let norm = 0;
    for (let i = 0; i < octaves; i++) {
        sum += valueNoise2(x * freq, z * freq, seed) * amp;
        norm += amp;
        amp *= gain;
        freq *= lacunarity;
    }
    return sum / norm;
}

// =========================
// Block / World
// =========================
const BLOCK = {
    AIR: 0,
    GRASS: 1,
    DIRT: 2,
    STONE: 3,
};

const BLOCK_NAME = {
    [BLOCK.AIR]: "Air",
    [BLOCK.GRASS]: "Grass",
    [BLOCK.DIRT]: "Dirt",
    [BLOCK.STONE]: "Stone",
};

const BLOCK_COLOR = {
    [BLOCK.GRASS]: new THREE.Color("#4caf50"),
    [BLOCK.DIRT]: new THREE.Color("#8d5a3b"),
    [BLOCK.STONE]: new THREE.Color("#7d7d7d"),
};

const WORLD = {
    height: 64,
    seaLevel: 18,
    chunkSize: 16,
    worldSeed: 1337,
    renderDistance: 4, // in chunks
    maxBuildY: 63,
};

function getBlockAt(wx, wy, wz) {
    // Build procedural terrain for wy >= 0
    if (wy < 0) return BLOCK.STONE;

    const chunkX = Math.floor(wx / WORLD.chunkSize);
    const chunkZ = Math.floor(wz / WORLD.chunkSize);

    // Terrain height (deterministic)
    const nx = wx / 80;
    const nz = wz / 80;

    const base = fbm2(nx, nz, WORLD.worldSeed, 4, 2.0, 0.5);
    const hills = fbm2(nx + 100, nz - 50, WORLD.worldSeed + 99, 3, 2.2, 0.5);
    const height = Math.floor(10 + base * 20 + hills * 12);

    if (wy > height) return BLOCK.AIR;

    // Top / subsurface
    if (wy === height) return BLOCK.GRASS;
    if (wy >= height - 3) return BLOCK.DIRT;
    return BLOCK.STONE;
}

// Allow edits (break/place) on top of procedural blocks
class BlockEdits {
    constructor() {
        /** @type {Map<string, number>} */
        this.map = new Map(); // key "x,y,z" -> blockId
    }
    _key(x, y, z) {
        return `${x},${y},${z}`;
    }
    get(x, y, z) {
        const k = this._key(x, y, z);
        if (!this.map.has(k)) return undefined;
        return this.map.get(k);
    }
    set(x, y, z, id) {
        const k = this._key(x, y, z);
        if (id === BLOCK.AIR) this.map.set(k, BLOCK.AIR);
        else this.map.set(k, id);
    }
    delete(x, y, z) {
        const k = this._key(x, y, z);
        this.map.delete(k);
    }
    clear() {
        this.map.clear();
    }
    has(x, y, z) {
        return this.map.has(this._key(x, y, z));
    }
}

const edits = new BlockEdits();

function getFinalBlock(x, y, z) {
    const edited = edits.get(x, y, z);
    if (edited !== undefined) return edited;
    return getBlockAt(x, y, z);
}

// =========================
// Chunk system
// =========================
class Chunk {
    constructor(cx, cz, renderer) {
        this.cx = cx;
        this.cz = cz;
        this.renderer = renderer;
        this.group = new THREE.Group();
        this.group.position.set(cx * WORLD.chunkSize, 0, cz * WORLD.chunkSize);

        /** @type {THREE.Mesh|null} */
        this.mesh = null;

        /** @type {boolean} */
        this.dirty = true;
    }

    rebuild() {
        // Remove old mesh
        if (this.mesh) {
            this.group.remove(this.mesh);
            this.mesh.geometry.dispose();
            if (Array.isArray(this.mesh.material)) {
                this.mesh.material.forEach((m) => m.dispose());
            } else {
                this.mesh.material.dispose();
            }
            this.mesh = null;
        }

        const size = WORLD.chunkSize;

        // We build faces only when neighbor is AIR.
        // Simple per-face color (MeshStandardMaterial per block not per face; we use vertex colors)
        const positions = [];
        const normals = [];
        const colors = [];
        const indices = [];
        let indexOffset = 0;

        const addFace = (x, y, z, dir, blockId) => {
            // dir: {nx,ny,nz} axis-aligned
            // cube vertices centered at integer grid:
            // voxel spans [x,x+1] etc
            const bx = x;
            const by = y;
            const bz = z;

            const col = BLOCK_COLOR[blockId] || new THREE.Color("#ffffff");

            // 8 corners
            const p000 = [bx, by, bz];
            const p100 = [bx + 1, by, bz];
            const p010 = [bx, by + 1, bz];
            const p110 = [bx + 1, by + 1, bz];

            const p001 = [bx, by, bz + 1];
            const p101 = [bx + 1, by, bz + 1];
            const p011 = [bx, by + 1, bz + 1];
            const p111 = [bx + 1, by + 1, bz + 1];

            // faces: 6 cases
            let faceVerts = null;

            // +X
            if (dir.nx === 1) faceVerts = [p101, p111, p100, p110];
            // -X
            else if (dir.nx === -1) faceVerts = [p000, p010, p001, p011];
            // +Y
            else if (dir.ny === 1) faceVerts = [p010, p110, p011, p111];
            // -Y
            else if (dir.ny === -1) faceVerts = [p000, p001, p100, p101];
            // +Z
            else if (dir.nz === 1) faceVerts = [p001, p011, p101, p111];
            // -Z
            else if (dir.nz === -1) faceVerts = [p000, p100, p010, p110];

            const n = [dir.nx, dir.ny, dir.nz];

            // two triangles (0,1,2) (2,1,3)
            const tri = [0, 1, 2, 2, 1, 3];

            for (let i = 0; i < 4; i++) {
                const v = faceVerts[i];
                positions.push(v[0], v[1], v[2]);
                normals.push(n[0], n[1], n[2]);
                colors.push(col.r, col.g, col.b);
            }
            for (let i = 0; i < 6; i++) {
                indices.push(indexOffset + tri[i]);
            }
            indexOffset += 4;
        };

        for (let lx = 0; lx < size; lx++) {
            for (let lz = 0; lz < size; lz++) {
                const wx = this.cx * size + lx;
                const wz = this.cz * size + lz;

                for (let wy = 0; wy < WORLD.height; wy++) {
                    const id = getFinalBlock(wx, wy, wz);
                    if (id === BLOCK.AIR) continue;

                    // neighbor checks
                    const neighbors = [
                        { dx: 1, dy: 0, dz: 0, dir: { nx: 1, ny: 0, nz: 0 } },
                        { dx: -1, dy: 0, dz: 0, dir: { nx: -1, ny: 0, nz: 0 } },
                        { dx: 0, dy: 1, dz: 0, dir: { nx: 0, ny: 1, nz: 0 } },
                        { dx: 0, dy: -1, dz: 0, dir: { nx: 0, ny: -1, nz: 0 } },
                        { dx: 0, dy: 0, dz: 1, dir: { nx: 0, ny: 0, nz: 1 } },
                        { dx: 0, dy: 0, dz: -1, dir: { nx: 0, ny: 0, nz: -1 } },
                    ];

                    for (const nb of neighbors) {
                        const nx = wx + nb.dx;
                        const ny = wy + nb.dy;
                        const nz = wz + nb.dz;

                        // outside bounds => render face
                        if (ny < 0 || ny >= WORLD.height) {
                            addFace(wx, wy, wz, nb.dir, id);
                            continue;
                        }
                        const nid = getFinalBlock(nx, ny, nz);
                        if (nid === BLOCK.AIR) {
                            addFace(wx, wy, wz, nb.dir, id);
                        }
                    }
                }
            }
        }

        const geom = new THREE.BufferGeometry();
        geom.setAttribute(
            "position",
            new THREE.Float32BufferAttribute(positions, 3)
        );
        geom.setAttribute(
            "normal",
            new THREE.Float32BufferAttribute(normals, 3)
        );
        geom.setAttribute(
            "color",
            new THREE.Float32BufferAttribute(colors, 3)
        );
        geom.setIndex(indices);

        geom.computeBoundingSphere();

        const mat = new THREE.MeshStandardMaterial({
            vertexColors: true,
            roughness: 1.0,
            metalness: 0.0,
        });

        const mesh = new THREE.Mesh(geom, mat);
        mesh.castShadow = false;
        mesh.receiveShadow = true;

        this.mesh = mesh;
        this.group.add(mesh);
        this.dirty = false;
    }
}

class ChunkManager {
    constructor(scene) {
        this.scene = scene;
        /** @type {Map<string, Chunk>} */
        this.chunks = new Map();
    }
    _key(cx, cz) {
        return `${cx},${cz}`;
    }
    getChunk(cx, cz) {
        return this.chunks.get(this._key(cx, cz));
    }
    ensureChunksAround(playerX, playerZ, renderDistance) {
        const size = WORLD.chunkSize;
        const pcx = Math.floor(playerX / size);
        const pcz = Math.floor(playerZ / size);

        const needed = new Set();
        for (let cz = pcz - renderDistance; cz <= pcz + renderDistance; cz++) {
            for (let cx = pcx - renderDistance; cx <= pcx + renderDistance; cx++) {
                needed.add(this._key(cx, cz));
                let c = this.getChunk(cx, cz);
                if (!c) {
                    c = new Chunk(cx, cz);
                    c.group.position.set(cx * size, 0, cz * size);
                    this.scene.add(c.group);
                    this.chunks.set(this._key(cx, cz), c);
                    // build next frame
                    c.rebuild();
                } else if (c.dirty) {
                    c.rebuild();
                }
            }
        }

        // Dispose chunks far away
        for (const [k, chunk] of this.chunks.entries()) {
            if (!needed.has(k)) {
                this.scene.remove(chunk.group);
                if (chunk.mesh) {
                    chunk.mesh.geometry.dispose();
                    if (Array.isArray(chunk.mesh.material)) {
                        chunk.mesh.material.forEach((m) => m.dispose());
                    } else {
                        chunk.mesh.material.dispose();
                    }
                }
                this.chunks.delete(k);
            }
        }
    }

    markDirtyByBlock(x, y, z) {
        const size = WORLD.chunkSize;
        const cx = Math.floor(x / size);
        const cz = Math.floor(z / size);
        const c = this.getChunk(cx, cz);
        if (c) {
            c.dirty = true;
            c.rebuild();
        }
    }

    rebuildAll() {
        for (const c of this.chunks.values()) {
            c.dirty = true;
            c.rebuild();
        }
    }

    clear() {
        for (const chunk of this.chunks.values()) {
            this.scene.remove(chunk.group);
            if (chunk.mesh) {
                chunk.mesh.geometry.dispose();
                if (Array.isArray(chunk.mesh.material)) {
                    chunk.mesh.material.forEach((m) => m.dispose());
                } else {
                    chunk.mesh.material.dispose();
                }
            }
        }
        this.chunks.clear();
    }
}

const scene = new THREE.Scene();
scene.fog = new THREE.Fog(0x8bd3ff, 60, 180);

// =========================
// Lighting + Day/Night
// =========================
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));

renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const hemi = new THREE.HemisphereLight(0xffffff, 0x2b6a8b, 0.55);
scene.add(hemi);

const dirLight = new THREE.DirectionalLight(0xffffff, 1.0);
dirLight.position.set(30, 60, 20);
dirLight.castShadow = true;
dirLight.shadow.mapSize.set(1024, 1024);
dirLight.shadow.camera.near = 1;
dirLight.shadow.camera.far = 200;
scene.add(dirLight);

const dayNight = {
    enabled: true,
    t: 0, // time accumulator
};

let difficulty = settingDifficulty.value;

function applyDifficulty() {
    // basic stub: controls movement tuning later
    difficulty = settingDifficulty.value;
}
applyDifficulty();

// =========================
// Camera / Controls
// =========================
const camera = new THREE.PerspectiveCamera(
    75,
    window.innerWidth / window.innerHeight,
    0.1,
    300
);

const player = {
    pos: new THREE.Vector3(0, 40, 0),
    vel: new THREE.Vector3(0, 0, 0),
    yaw: 0,
    pitch: 0,
    onGround: false,
    // Character dimensions
    w: 0.6, // width (x/z)
    h: 1.8, // height
    eye: 1.62, // eye height from feet
};

const controls = {
    mouseLookEnabled: true,
    locked: false,
    moveForward: false,
    moveBackward: false,
    moveLeft: false,
    moveRight: false,
    jump: false,
};

function updateCamera() {
    const cosPitch = Math.cos(player.pitch);
    const sinPitch = Math.sin(player.pitch);
    camera.position.copy(player.pos);
    camera.position.y += player.eye;

    const dir = new THREE.Vector3(
        Math.sin(player.yaw) * cosPitch,
        sinPitch,
        Math.cos(player.yaw) * cosPitch
    );
    camera.lookAt(camera.position.clone().add(dir));
}

// =========================
// Movement + collision (simple voxel AABB)
// =========================
const physics = {
    gravity: 20,
    jumpSpeed: 7.2,
    moveSpeed: 6.0,
    airControl: 0.6,
};

function worldIsSolid(x, y, z) {
    const id = getFinalBlock(x, y, z);
    return id !== BLOCK.AIR;
}

function resolveCollisions(nextPos) {
    // AABB for player: feet at nextPos.y, spans [x - w/2, x+w/2] and [y, y+h]
    const halfW = player.w / 2;
    const minX = nextPos.x - halfW;
    const maxX = nextPos.x + halfW;
    const minZ = nextPos.z - halfW;
    const maxZ = nextPos.z + halfW;

    const minY = nextPos.y;
    const maxY = nextPos.y + player.h;

    let collided = false;
    let onGround = false;

    // Sample voxel cells overlapping the AABB and push out axis-by-axis (coarse)
    // We'll do a conservative approach: test and clamp using movement axes
    // Here: attempt X, then Z, then Y.
    // We'll use current player.pos as base for axes resolution.

    // X resolve
    {
        const xTry = nextPos.x;
        const y0 = Math.floor(minY);
        const y1 = Math.floor(maxY);
        const z0 = Math.floor(minZ);
        const z1 = Math.floor(maxZ);

        const xLeft = Math.floor(xTry - halfW);
        const xRight = Math.floor(xTry + halfW - 1e-6);

        // If moving into solid, clamp
        // check left side
        let hit = false;
        for (let y = y0; y <= y1; y++) {
            for (let z = z0; z <= z1; z++) {
                if (worldIsSolid(xLeft, y, z)) hit = true;
            }
        }
        if (hit) {
            collided = true;
            nextPos.x = Math.floor(xTry - halfW) + 1 + halfW;
        } else {
            // check right side
            hit = false;
            for (let y = y0; y <= y1; y++) {
                for (let z = z0; z <= z1; z++) {
                    if (worldIsSolid(xRight + 1, y, z)) hit = true;
                }
            }
            if (hit) {
                collided = true;
                nextPos.x = Math.floor(xTry + halfW - 1e-6) - halfW;
            }
        }
    }

    // Z resolve
    {
        const zTry = nextPos.z;
        const y0 = Math.floor(minY);
        const y1 = Math.floor(maxY);
        const x0 = Math.floor(minX);
        const x1 = Math.floor(maxX);

        const zBack = Math.floor(zTry - halfW);
        const zFront = Math.floor(zTry + halfW - 1e-6);

        let hit = false;
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) {
                if (worldIsSolid(x, y, zBack)) hit = true;
            }
        }
        if (hit) {
            collided = true;
            nextPos.z = Math.floor(zTry - halfW) + 1 + halfW;
        } else {
            hit = false;
            for (let y = y0; y <= y1; y++) {
                for (let x = x0; x <= x1; x++) {
                    if (worldIsSolid(x, y, zFront + 1)) hit = true;
                }
            }
            if (hit) {
                collided = true;
                nextPos.z = Math.floor(zTry + halfW - 1e-6) - halfW;
            }
        }
    }

    // Y resolve
    {
        const yTry = nextPos.y;
        const x0 = Math.floor(nextPos.x - halfW);
        const x1 = Math.floor(nextPos.x + halfW - 1e-6);
        const z0 = Math.floor(nextPos.z - halfW);
        const z1 = Math.floor(nextPos.z + halfW - 1e-6);

        // check feet going down
        // if nextPos.y is penetrating solid, clamp
        const yBottom = Math.floor(yTry);
        const yTop = Math.floor(yTry + player.h);

        // If colliding from above (falling), clamp to top of block
        let hit = false;
        for (let x = x0; x <= x1; x++) {
            for (let z = z0; z <= z1; z++) {
                if (worldIsSolid(x, yTop + 1, z)) {
                    hit = true;
                }
            }
        }

        // We'll do a direct ground check:
        const yBelow = Math.floor(yTry - 1e-6);
        hit = false;
        for (let x = x0; x <= x1; x++) {
            for (let z = z0; z <= z1; z++) {
                if (worldIsSolid(x, yBelow, z)) hit = true;
            }
        }
        if (hit && player.vel.y <= 0) {
            onGround = true;
            collided = true;
            // stand on block top
            nextPos.y = yBelow + 1;
            player.vel.y = 0;
        } else {
            // ceiling collision: clamp if head hits block
            const yHead = Math.floor(yTry + player.h);
            hit = false;
            for (let x = x0; x <= x1; x++) {
                for (let z = z0; z <= z1; z++) {
                    if (worldIsSolid(x, yHead, z)) hit = true;
                }
            }
            if (hit && player.vel.y > 0) {
                collided = true;
                // bump below ceiling
                nextPos.y = yHead - player.h - 1e-4;
                player.vel.y = 0;
            }
        }
    }

    player.onGround = onGround;
    return { collided };
}

function getForwardRight() {
    const forward = new THREE.Vector3(Math.sin(player.yaw), 0, Math.cos(player.yaw));
    const right = new THREE.Vector3(forward.z, 0, -forward.x);
    return { forward, right };
}

// =========================
// Raycasting for blocks
// =========================
const raycaster = new THREE.Raycaster();
const interaction = {
    range: 6.0,
    cooldownMs: 130,
    lastAction: 0,
};

function getLookDirection() {
    const cosPitch = Math.cos(player.pitch);
    const sinPitch = Math.sin(player.pitch);
    return new THREE.Vector3(
        Math.sin(player.yaw) * cosPitch,
        sinPitch,
        Math.cos(player.yaw) * cosPitch
    );
}

function rayToBlock() {
    const origin = camera.position.clone();
    const dir = getLookDirection().normalize();
    raycaster.set(origin, dir);
    const maxDist = interaction.range;

    const point = origin.clone().add(dir.multiplyScalar(maxDist));

    // DDA stepping along grid
    // Convert to voxel coordinates at cell boundaries
    let x = Math.floor(origin.x);
    let y = Math.floor(origin.y);
    let z = Math.floor(origin.z);

    const endX = point.x;
    const endY = point.y;
    const endZ = point.z;

    const stepX = dir.x > 0 ? 1 : -1;
    const stepY = dir.y > 0 ? 1 : -1;
    const stepZ = dir.z > 0 ? 1 : -1;

    const tDeltaX = dir.x !== 0 ? Math.abs(1 / dir.x) : Infinity;
    const tDeltaY = dir.y !== 0 ? Math.abs(1 / dir.y) : Infinity;
    const tDeltaZ = dir.z !== 0 ? Math.abs(1 / dir.z) : Infinity;

    const xBound = stepX > 0 ? x + 1 : x;
    const yBound = stepY > 0 ? y + 1 : y;
    const zBound = stepZ > 0 ? z + 1 : z;

    let tMaxX = dir.x !== 0 ? (xBound - origin.x) / dir.x : Infinity;
    let tMaxY = dir.y !== 0 ? (yBound - origin.y) / dir.y : Infinity;
    let tMaxZ = dir.z !== 0 ? (zBound - origin.z) / dir.z : Infinity;

    // Ensure tMax are positive-ish
    if (tMaxX < 0) tMaxX = 0;
    if (tMaxY < 0) tMaxY = 0;
    if (tMaxZ < 0) tMaxZ = 0;

    const maxSteps = 128;
    for (let i = 0; i < maxSteps; i++) {
        if (y >= 0 && y < WORLD.height) {
            if (getFinalBlock(x, y, z) !== BLOCK.AIR) {
                return { hit: true, x, y, z };
            }
        }

        if (tMaxX < tMaxY) {
            if (tMaxX < tMaxZ) {
                x += stepX;
                tMaxX += tDeltaX;
            } else {
                z += stepZ;
                tMaxZ += tDeltaZ;
            }
        } else {
            if (tMaxY < tMaxZ) {
                y += stepY;
                tMaxY += tDeltaY;
            } else {
                z += stepZ;
                tMaxZ += tDeltaZ;
            }
        }

        // stop if we passed the end
        const dist = point.distanceToSquared(new THREE.Vector3(x + 0.5, y + 0.5, z + 0.5));
        if (dist < 0.05) break;
        // rough bound:
        if (Math.abs(x - origin.x) + Math.abs(z - origin.z) > interaction.range + 2) break;
    }

    return { hit: false };
}

function doBreakPlace(kind) {
    // kind: "break" or "place"
    const now = performance.now();
    if (now - interaction.lastAction < interaction.cooldownMs) return;
    interaction.lastAction = now;

    if (!controls.locked) return;

    const hit = rayToBlock();
    if (!hit.hit) return;

    const { x, y, z } = hit;

    if (kind === "break") {
        edits.set(x, y, z, BLOCK.AIR);
        chunkManager.markDirtyByBlock(x, y, z);
        // update selected block label (inventory currently single stack)
    } else if (kind === "place") {
        const selected = inventory.selectedId;
        if (selected === BLOCK.AIR) return;
        // Place adjacent block depending on direction:
        // we can approximate by using look dir sign.
        const dir = getLookDirection();
        let px = x;
        let py = y;
        let pz = z;
        if (Math.abs(dir.x) >= Math.abs(dir.y) && Math.abs(dir.x) >= Math.abs(dir.z)) px += dir.x > 0 ? 1 : -1;
        else if (Math.abs(dir.y) >= Math.abs(dir.x) && Math.abs(dir.y) >= Math.abs(dir.z)) py += dir.y > 0 ? 1 : -1;
        else pz += dir.z > 0 ? 1 : -1;

        if (py < 0 || py >= WORLD.height) return;
        if (getFinalBlock(px, py, pz) !== BLOCK.AIR) return;

        edits.set(px, py, pz, selected);
        chunkManager.markDirtyByBlock(px, py, pz);
    }
}

// =========================
// Inventory (basic 1-9 hotbar)
// =========================
const inventory = {
    selectedId: BLOCK.GRASS,
    // hotbar order
    hotbar: [BLOCK.GRASS, BLOCK.DIRT, BLOCK.STONE, BLOCK.AIR, BLOCK.AIR, BLOCK.AIR, BLOCK.AIR, BLOCK.AIR, BLOCK.AIR],
    selectedIndex: 0,
};

function syncInventoryUI() {
    selectedBlockEl.textContent = BLOCK_NAME[inventory.selectedId] || "Block";
    invGrid.innerHTML = "";
    for (let i = 0; i < 9; i++) {
        const id = inventory.hotbar[i];
        const el = document.createElement("div");
        el.className = "inv-item" + (i === inventory.selectedIndex ? " selected" : "");
        el.textContent = id === BLOCK.AIR ? "Empty" : BLOCK_NAME[id];
        el.addEventListener("click", () => {
            inventory.selectedIndex = i;
            inventory.selectedId = inventory.hotbar[i];
            syncInventoryUI();
        });
        invGrid.appendChild(el);
    }
}
syncInventoryUI();

function openPanel(panelEl, open) {
    panelEl.classList.toggle("hidden", !open);
}

// =========================
// Settings bindings
// =========================
function applySettings() {
    WORLD.renderDistance = Number(settingRenderDistance.value);
    settingRenderDistanceVal.textContent = String(WORLD.renderDistance);

    renderer.shadowMap.enabled = settingShadows.value === "on";

    dayNight.enabled = settingDayNight.value === "on";
    applyDifficulty();
}
applySettings();

settingRenderDistance.addEventListener("input", () => {
    applySettings();
});
settingShadows.addEventListener("change", () => {
    applySettings();
    renderer.shadowMap.enabled = settingShadows.value === "on";
});
settingDayNight.addEventListener("change", () => {
    applySettings();
});
settingDifficulty.addEventListener("change", () => {
    applySettings();
});
settingTextures.addEventListener("click", () => {
    // stub for future texture toggle
    alert("Texture toggle (stub) - sẽ nâng cấp ở bước refactor tiếp theo.");
});
settingEntities.addEventListener("click", () => {
    // stub for future entities/mods
    alert("Entities/Mods (stub) - sẽ thêm gà/lợn/bò/sói và quái ở bước sau.");
});

resetWorldBtn.addEventListener("click", () => {
    edits.clear();
    chunkManager.clear();
    // reset player
    player.pos.set(0, 40, 0);
});

// =========================
// Input
// =========================
function setControlsLocked(locked) {
    controls.locked = locked;
    if (locked) {
        canvas.requestPointerLock?.();
    } else {
        document.exitPointerLock?.();
    }
}

canvas.addEventListener("click", () => {
    if (!controls.locked) setControlsLocked(true);
});

// Pointer lock mouse look
document.addEventListener("pointerlockchange", () => {
    controls.locked = document.pointerLockElement === canvas;
});

document.addEventListener("mousemove", (e) => {
    if (!controls.mouseLookEnabled || !controls.locked) return;

    const sensitivity = 0.0022;
    player.yaw -= e.movementX * sensitivity;
    player.pitch -= e.movementY * sensitivity;
    player.pitch = clamp(player.pitch, -Math.PI / 2 + 0.02, Math.PI / 2 - 0.02);
    updateCamera();
});

window.addEventListener("keydown", (e) => {
    if (e.code === "Escape") {
        if (!settingsPanel.classList.contains("hidden")) openPanel(settingsPanel, false);
        if (controls.locked) setControlsLocked(false);
        return;
    }

    if (e.code === "Tab") {
        e.preventDefault();
        const willOpen = inventoryPanel.classList.contains("hidden");
        openPanel(inventoryPanel, willOpen);
        if (willOpen) setControlsLocked(false);
        else setControlsLocked(true);
        syncInventoryUI();
        return;
    }

    if (e.code === "KeyI") {
        // settings shortcut (stub)
        openPanel(settingsPanel, !settingsPanel.classList.contains("hidden"));
        return;
    }

    // Settings close/open
    if (e.code === "KeyP") {
        openPanel(settingsPanel, !settingsPanel.classList.contains("hidden"));
        return;
    }

    if (!controls.locked) return;

    if (e.code === "KeyW") controls.moveForward = true;
    if (e.code === "KeyS") controls.moveBackward = true;
    if (e.code === "KeyA") controls.moveLeft = true;
    if (e.code === "KeyD") controls.moveRight = true;
    if (e.code === "Space") controls.jump = true;

    // Hotbar select 1-9
    const num = Number(e.key);
    if (num >= 1 && num <= 9) {
        const idx = num - 1;
        inventory.selectedIndex = idx;
        inventory.selectedId = inventory.hotbar[idx];
        syncInventoryUI();
    }
});

window.addEventListener("keyup", (e) => {
    if (e.code === "KeyW") controls.moveForward = false;
    if (e.code === "KeyS") controls.moveBackward = false;
    if (e.code === "KeyA") controls.moveLeft = false;
    if (e.code === "KeyD") controls.moveRight = false;
    if (e.code === "Space") controls.jump = false;
});

// Mouse interactions: LMB break, RMB place
window.addEventListener("contextmenu", (e) => e.preventDefault());

window.addEventListener("mousedown", (e) => {
    if (!controls.locked) return;
    if (e.button === 0) doBreakPlace("break"); // LMB
    if (e.button === 2) doBreakPlace("place"); // RMB
});

invCloseBtn.addEventListener("click", () => {
    openPanel(inventoryPanel, false);
    setControlsLocked(true);
});
settingsCloseBtn.addEventListener("click", () => {
    openPanel(settingsPanel, false);
});

// open settings with Esc handled above; we'll add quick toggle with KeyP already stub

window.addEventListener("resize", () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
});

// =========================
// Init world & player
// =========================
scene.background = new THREE.Color("#8bd3ff");

chunkManager = new ChunkManager(scene);

// spawn player near origin on terrain
function findSpawnY(x, z) {
    for (let y = WORLD.height - 1; y >= 0; y--) {
        const id = getFinalBlock(x, y, z);
        if (id !== BLOCK.AIR) return y + 1;
    }
    return 40;
}

player.pos.set(0, findSpawnY(0, 0) + 0.01, 0);
player.yaw = 0;
player.pitch = 0;
updateCamera();

// =========================
// Render loop
// =========================
let last = performance.now();
let fpsAcc = 0;
let fpsFrames = 0;
let fpsLastEmit = performance.now();

function updateDayNight(dt) {
    if (!dayNight.enabled) {
        dirLight.intensity = 1.0;
        hemi.intensity = 0.55;
        return;
    }

    dayNight.t += dt;
    // one cycle ~ 2.5 min (adjust)
    const cycle = 150; // seconds
    const t = (dayNight.t % cycle) / cycle; // 0..1
    // t=0 => midnight? We'll map to: sunrise ~0.25
    const sunAngle = t * Math.PI * 2;
    const daylight = Math.max(0, Math.sin(sunAngle - Math.PI / 2)); // 0 at night, 1 at day
    const night = 1 - daylight;

    // Adjust background tint
    const dayCol = new THREE.Color("#8bd3ff");
    const nightCol = new THREE.Color("#0b1633");
    scene.background = dayCol.clone().lerp(nightCol, night);

    dirLight.position.set(
        30 * Math.cos(sunAngle),
        60 * Math.sin(sunAngle) + 10,
        20 * Math.sin(sunAngle * 0.7)
    );
    dirLight.intensity = 0.15 + daylight * 1.1;

    hemi.intensity = 0.12 + daylight * 0.55;

    // fog
    scene.fog.near = 60;
    scene.fog.far = 180;

    // UI
    const isNight = night > 0.5;
    timeEl.textContent = isNight ? "Day: Night" : "Day: Day";
}

function updatePlayer(dt) {
    const { forward, right } = getForwardRight();

    const wishX =
        (controls.moveRight ? 1 : 0) - (controls.moveLeft ? 1 : 0);
    const wishZ =
        (controls.moveForward ? 1 : 0) - (controls.moveBackward ? 1 : 0);

    const wish = new THREE.Vector3();
    wish.addScaledVector(forward, wishZ);
    wish.addScaledVector(right, wishX);
    if (wish.lengthSq() > 0) wish.normalize();

    const speed = physics.moveSpeed * (player.onGround ? 1.0 : physics.airControl);

    // Apply horizontal acceleration (simple)
    player.vel.x = wish.x * speed;
    player.vel.z = wish.z * speed;

    // Gravity
    if (!player.onGround) {
        player.vel.y -= physics.gravity * dt;
    }

    // Jump
    if (controls.jump && player.onGround) {
        player.vel.y = physics.jumpSpeed;
        player.onGround = false;
    }

    // Integrate
    const next = player.pos.clone().addScaledVector(player.vel, dt);

    // Clamp within world bounds (x/z infinite for now)
    // Basic Y bounds: keep within [0, height-1]
    if (next.y < 1) {
        next.y = 1;
        player.vel.y = 0;
        player.onGround = true;
    }
    next.y = clamp(next.y, 0, WORLD.height - 0.01);

    resolveCollisions(next);
    player.pos.copy(next);
}

const chunkRenderBudget = {
    // to optimize: rebuild at most N times per frame
    maxChunksRebuildPerFrame: 1,
};

let rebuildQueued = false;

function tick() {
    const now = performance.now();
    const dt = Math.min(0.033, (now - last) / 1000);
    last = now;

    // Day/night
    updateDayNight(dt);

    // Player physics
    if (!inventoryPanel.classList.contains("hidden") && !settingsPanel.classList.contains("hidden")) {
        // if panels open, don't move
    } else {
        updatePlayer(dt);
    }

    // Chunk updates
    chunkManager.ensureChunksAround(player.pos.x, player.pos.z, WORLD.renderDistance);

    // Camera
    updateCamera();

    // Stats
    fpsAcc += 1 / dt;
    fpsFrames++;
    if (now - fpsLastEmit > 400) {
        fpsEl.textContent = `FPS: ${Math.round(fpsAcc / fpsFrames)}`;
        fpsAcc = 0;
        fpsFrames = 0;
        fpsLastEmit = now;
    }

    posEl.textContent = `XYZ: ${player.pos.x.toFixed(1)}, ${player.pos.y.toFixed(1)}, ${player.pos.z.toFixed(1)}`;

    renderer.render(scene, camera);
    requestAnimationFrame(tick);
}

fpsEl.textContent = "FPS: --";
timeEl.textContent = "Day: --";
tick();

// =========================
// Simple global state for module order
// =========================
// use var to avoid TDZ so tick()/handlers can safely reference it
var chunkManager = null;
