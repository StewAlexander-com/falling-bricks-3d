import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import * as C from './config';
import { VIEW, VIEW_BOTTOM, VIEW_TOP, fitCamera } from './camera';
import type { RGB, Sim } from './sim';

export type Quality = 'high' | 'medium' | 'low';

const MAX_BRICKS = 40;
const MAX_PARTS = 120;
const TRAIL_LEN = 6;
const WALL_Z = -34;
const GRAVITY = -1100;

const QUALITY: Record<Quality, { dpr: number; shadow: number }> = {
  high: { dpr: 2, shadow: 2048 },
  medium: { dpr: 1.5, shadow: 1024 },
  low: { dpr: 1, shadow: 0 },
};

const toX = (simX: number) => simX - C.FIELD_W / 2;

function ballTexture() {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 128;
  const g = c.getContext('2d')!;
  const grad = g.createLinearGradient(0, 0, 0, 128);
  grad.addColorStop(0, '#7fc0ff');
  grad.addColorStop(0.5, '#2f7bff');
  grad.addColorStop(1, '#1440a8');
  g.fillStyle = grad;
  g.fillRect(0, 0, 256, 128);
  g.fillStyle = 'rgba(255,255,255,0.9)';
  g.fillRect(0, 60, 256, 8);
  for (const u of [0, 64, 128, 192]) g.fillRect(u - 3, 0, 6, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// A repeatable fine-grain height field breaks up highlights on the cast bricks.
function brickGrain() {
  const size = 64;
  const pixels = new Uint8Array(size * size);
  let seed = 17;
  for (let i = 0; i < pixels.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    pixels[i] = seed >>> 24;
  }
  const texture = new THREE.DataTexture(pixels, size, size, THREE.RedFormat);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

function glowTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.25, 'rgba(255,255,255,0.45)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** Vertical gradient plane: white at the bottom fading to black, for additive speed streaks. */
function streakGeometry() {
  const geo = new THREE.PlaneGeometry(1, 1, 1, 4);
  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    // Falls away quickly, so the streak reads as motion behind the brick
    // rather than a solid bar competing with it.
    const k = Math.pow(1 - (pos.getY(i) + 0.5), 2.4);
    colors.set([k, k, k], i * 3);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.translate(0, 0.5, 0);
  return geo;
}

export class Renderer {
  readonly gl: THREE.WebGLRenderer;
  quality: Quality;

  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(VIEW.fov, 1, 10, 6000);
  private camBase = new THREE.Vector3();
  private worldPerPx = 1;
  private insets = { top: 0, bottom: 0 };

  private bricks: THREE.InstancedMesh;
  private streaks: THREE.InstancedMesh;
  private ball: THREE.Mesh;
  private shield: THREE.Mesh;
  private ballGlow: THREE.Sprite;
  private ballLight: THREE.PointLight;
  private trail: THREE.Mesh[] = [];
  private trailHist: { x: number; t: number }[] = [];
  private key: THREE.DirectionalLight;
  private hemi: THREE.HemisphereLight;

  private parts: THREE.InstancedMesh;
  private p = {
    pos: new Float32Array(MAX_PARTS * 3),
    vel: new Float32Array(MAX_PARTS * 3),
    rot: new Float32Array(MAX_PARTS * 3),
    spin: new Float32Array(MAX_PARTS * 3),
    life: new Float32Array(MAX_PARTS),
    max: new Float32Array(MAX_PARTS),
    size: new Float32Array(MAX_PARTS),
    next: 0,
  };

  private shake = 0;
  private flash = 0;
  private ballSpin = 0;
  private trailFade = 0;
  private time = 0;
  private reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  private m = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private e = new THREE.Euler();
  private v = new THREE.Vector3();
  private s = new THREE.Vector3();
  private col = new THREE.Color();
  private white = new THREE.Color(1.6, 1.6, 1.6);
  private zAxis = new THREE.Vector3(0, 0, 1);

  constructor(canvas: HTMLCanvasElement, quality: Quality) {
    this.quality = quality;
    this.gl = new THREE.WebGLRenderer({
      canvas,
      antialias: window.devicePixelRatio < 2,
      powerPreference: 'high-performance',
      stencil: false,
    });
    this.gl.toneMapping = THREE.NeutralToneMapping;
    this.gl.toneMappingExposure = 1.0;
    this.gl.shadowMap.type = THREE.PCFShadowMap;

    const pmrem = new THREE.PMREMGenerator(this.gl);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.3;
    pmrem.dispose();
    this.scene.background = new THREE.Color('#05060d');

    // Ambient only. Anything it adds to a brick's front face is contrast the
    // key and the uplight have to fight, so it stays low and cool.
    this.hemi = new THREE.HemisphereLight('#9fb0ff', '#2e2145', 0.55);
    this.scene.add(this.hemi);

    // High and off to the left, so a brick's face runs bright at the top and
    // falls away toward the bottom instead of being one flat wash of colour.
    // The wall is only 18 units behind a brick, so even at this angle the
    // shadow stays a contact shadow rather than a second brick.
    this.key = new THREE.DirectionalLight('#fff1dc', 2.5);
    this.key.position.set(-0.42 * 1600, C.FIELD_H / 2 + 0.72 * 1600, 1600);
    this.key.target.position.set(0, C.FIELD_H / 2, 0);
    const sc = this.key.shadow.camera;
    sc.left = -C.FIELD_W / 2 - 120;
    sc.right = C.FIELD_W / 2 + 120;
    sc.top = C.FIELD_H / 2 + 200;
    sc.bottom = -C.FIELD_H / 2 - 160;
    sc.near = 1000;
    sc.far = 2400;
    this.key.shadow.bias = -0.00025;
    this.key.shadow.normalBias = 0.6;
    this.key.shadow.radius = 2;
    this.scene.add(this.key, this.key.target);

    // The camera looks up the shaft, so the underside is the second face of a
    // brick the player ever sees and the key never reaches it. This fill is
    // aimed almost straight up, in the floor line's own colour: it has to
    // light the bottom without spilling onto the face, because the difference
    // between the two is the whole reason a brick reads as a solid block.
    const under = new THREE.DirectionalLight('#ff5f90', 1.5);
    under.position.set(90, -1600, 110);
    under.target.position.set(0, C.FIELD_H / 2, 0);
    this.scene.add(under, under.target);

    this.buildWorld();

    // A small radius keeps most of the face flat; at 4.5 the bevel ate enough
    // of a 22-unit brick that it read as a pill rather than a block.
    const brickGeo = new RoundedBoxGeometry(C.BRICK_W, C.BRICK_H, C.BRICK_DEPTH, 3, 2.4);
    const brickMat = new THREE.MeshStandardMaterial({
      roughness: 0.59, metalness: 0.04, bumpMap: brickGrain(), bumpScale: 0.55,
    });
    // Bricks are partly self-lit by their own instance colour, so hot (fast)
    // bricks, whose colour is boosted above 1, glow and stay readable on the dark wall.
    brickMat.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        '#include <emissivemap_fragment>\n  totalEmissiveRadiance += vColor.rgb * 0.08;',
      );
    };
    this.bricks = new THREE.InstancedMesh(brickGeo, brickMat, MAX_BRICKS);
    this.bricks.castShadow = true;
    this.bricks.receiveShadow = true;
    this.bricks.frustumCulled = false;
    this.bricks.setColorAt(0, this.col.set(1, 1, 1));
    this.bricks.count = 0;
    this.scene.add(this.bricks);

    const streakMat = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.streaks = new THREE.InstancedMesh(streakGeometry(), streakMat, MAX_BRICKS);
    this.streaks.frustumCulled = false;
    this.streaks.setColorAt(0, this.col.set(0, 0, 0));
    this.streaks.count = 0;
    this.scene.add(this.streaks);

    this.ball = new THREE.Mesh(
      new THREE.SphereGeometry(C.BALL_RADIUS, 40, 24),
      new THREE.MeshPhysicalMaterial({
        clearcoat: 0.85, clearcoatRoughness: 0.16,
        map: ballTexture(),
        roughness: 0.16,
        metalness: 0.25,
        emissive: '#1a4dff',
        emissiveIntensity: 0.35,
      }),
    );
    this.ball.castShadow = true;
    this.ball.receiveShadow = true;
    this.ball.position.set(0, C.BALL_Y, 0);
    this.scene.add(this.ball);

    this.shield = new THREE.Mesh(
      new THREE.TorusGeometry(C.BALL_RADIUS + 6, 1.6, 8, 48),
      new THREE.MeshBasicMaterial({ color: '#82ffe4' }),
    );
    this.shield.visible = false;
    this.scene.add(this.shield);

    this.ballGlow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: glowTexture(),
        color: '#3f8cff',
        transparent: true,
        opacity: 0.55,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    this.ballGlow.scale.setScalar(C.BALL_RADIUS * 6);
    this.scene.add(this.ballGlow);

    this.ballLight = new THREE.PointLight('#75aeff', 4200, 260, 2);
    this.scene.add(this.ballLight);

    const trailGeo = new THREE.SphereGeometry(C.BALL_RADIUS, 16, 12);
    for (let i = 0; i < TRAIL_LEN; i++) {
      const mesh = new THREE.Mesh(
        trailGeo,
        new THREE.MeshBasicMaterial({
          color: '#3b7dff',
          transparent: true,
          opacity: 0.22 * (1 - i / TRAIL_LEN),
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      mesh.scale.setScalar(0.92 - i * 0.1);
      mesh.position.z = -2 - i;
      this.trail.push(mesh);
      this.scene.add(mesh);
    }

    this.parts = new THREE.InstancedMesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ roughness: 0.4, emissive: '#ffffff', emissiveIntensity: 0.15 }),
      MAX_PARTS,
    );
    this.parts.frustumCulled = false;
    this.parts.setColorAt(0, this.col.set(1, 1, 1));
    this.parts.count = MAX_PARTS;
    this.m.makeScale(0, 0, 0);
    for (let i = 0; i < MAX_PARTS; i++) this.parts.setMatrixAt(i, this.m);
    this.scene.add(this.parts);

    this.applyQuality();
  }

  private buildWorld() {
    const loader = new THREE.TextureLoader();
    const tex = loader.load(`${import.meta.env.BASE_URL}img/wall.webp`);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = 4;
    const wallW = 7000;
    const wallH = 4200;
    tex.repeat.set(wallW / 420, wallH / 560);

    const wall = new THREE.Mesh(
      new THREE.PlaneGeometry(wallW, wallH),
      new THREE.MeshStandardMaterial({ map: tex, bumpMap: tex, bumpScale: 3.5, color: '#c4ccff', roughness: 0.93, metalness: 0 }),
    );
    wall.position.set(0, C.FIELD_H / 2, WALL_Z);
    wall.receiveShadow = true;
    this.scene.add(wall);

    // Cool wash from the top of the shaft, where the bricks come from.
    const topLight = new THREE.PointLight('#a6bcff', 94000, 950, 2);
    topLight.position.set(0, C.FIELD_H + 60, 120);
    this.scene.add(topLight);

    // Glowing rails and floor line frame the playfield on wide screens.
    const railMat = new THREE.MeshStandardMaterial({
      color: '#1d2340',
      emissive: '#5b6cff',
      emissiveIntensity: 0.45,
      roughness: 0.3,
      metalness: 0.6,
    });
    const railH = VIEW_TOP - VIEW_BOTTOM + 400;
    for (const side of [-1, 1]) {
      const rail = new THREE.Mesh(new THREE.BoxGeometry(6, railH, 18), railMat);
      rail.position.set(side * (C.FIELD_W / 2 + 5), (VIEW_TOP + VIEW_BOTTOM) / 2, -6);
      rail.castShadow = true;
      rail.receiveShadow = true;
      this.scene.add(rail);
    }
    // Rungs on the back wall, evenly spaced in world space so perspective
    // bunches them toward the top. They are what tells the player the shaft
    // has length during the first few levels, when two bricks are falling
    // through what is otherwise an empty rectangle. They run well past the
    // rails and sit a long way behind the play plane so there is never a
    // moment of wondering whether one is something to dodge.
    const rungGeo = new THREE.BoxGeometry(C.FIELD_W + 150, 2.5, 2);
    const rungMat = new THREE.MeshBasicMaterial({
      color: '#262f66',
      transparent: true,
      opacity: 0.45,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const step = 78;
    const rungs = new THREE.InstancedMesh(rungGeo, rungMat, Math.ceil((VIEW_TOP - VIEW_BOTTOM) / step) + 1);
    let n = 0;
    for (let y = VIEW_BOTTOM + step; y < VIEW_TOP; y += step) {
      rungs.setMatrixAt(n++, this.m.makeTranslation(0, y, WALL_Z + 3));
    }
    rungs.count = n;
    rungs.frustumCulled = false;
    this.scene.add(rungs);

    const floor = new THREE.Mesh(
      new THREE.BoxGeometry(C.FIELD_W + 16, 4, 30),
      new THREE.MeshStandardMaterial({ color: '#2a1030', emissive: '#ff3d6e', emissiveIntensity: 0.9 }),
    );
    floor.position.set(0, -6, -4);
    this.scene.add(floor);
  }

  setQuality(q: Quality) {
    if (q === this.quality) return;
    this.quality = q;
    this.applyQuality();
  }

  private applyQuality() {
    const cfg = QUALITY[this.quality];
    this.gl.setPixelRatio(Math.min(window.devicePixelRatio, cfg.dpr));
    const shadows = cfg.shadow > 0;
    this.gl.shadowMap.enabled = shadows;
    this.key.castShadow = shadows;
    if (shadows) {
      this.key.shadow.mapSize.set(cfg.shadow, cfg.shadow);
      this.key.shadow.map?.dispose();
      this.key.shadow.map = null;
    }
    this.scene.traverse((o) => {
      const mat = (o as THREE.Mesh).material as THREE.Material | undefined;
      if (mat) mat.needsUpdate = true;
    });
    this.resize();
  }

  /** Reserve screen space (CSS px) the HUD covers so bricks are never hidden behind it. */
  setInsets(top: number, bottom: number) {
    this.insets = { top, bottom };
    this.resize();
  }

  resize() {
    const canvas = this.gl.domElement;
    const w = canvas.clientWidth || window.innerWidth;
    const h = canvas.clientHeight || window.innerHeight;
    this.gl.setSize(w, h, false);
    const aspect = w / h;
    this.camera.aspect = aspect;

    this.camera.updateProjectionMatrix();

    const ndcTop = 1 - (2 * this.insets.top) / h;
    const ndcBot = -1 + (2 * this.insets.bottom) / h;
    this.camTarget.copy(fitCamera(this.camera, ndcTop, ndcBot));
    this.camBase.copy(this.camera.position);

    // The ball's row in clip space, as a start point and a direction. Solving
    // against these turns a screen x into a position along the row exactly,
    // for any camera angle. Both are fixed until the next resize.
    const vp = this.m.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
    this.rowStart.set(-C.FIELD_W / 2, C.BALL_Y, 0, 1).applyMatrix4(vp);
    this.rowDir.set(C.FIELD_W, 0, 0, 0).applyMatrix4(vp);

    const a = this.v.set(-50, C.BALL_Y, 0).project(this.camera).x;
    const b = this.v.set(50, C.BALL_Y, 0).project(this.camera).x;
    this.worldPerPx = 100 / (((b - a) / 2) * w);
  }

  private camTarget = new THREE.Vector3();
  private rowStart = new THREE.Vector4();
  private rowDir = new THREE.Vector4();

  /**
   * Sim-space x on the ball's row that sits under the given client x.
   *
   * The row projects to a straight line on screen, so a point along it is
   * `start + t * dir` in clip space and its screen x is the ratio of the x and
   * w components. Setting that equal to the pointer leaves one linear equation
   * in t, which stays exact however the camera is yawed or pitched.
   */
  screenToSimX(clientX: number) {
    const rect = this.gl.domElement.getBoundingClientRect();
    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const den = this.rowDir.x - ndcX * this.rowDir.w;
    if (Math.abs(den) < 1e-9) return C.FIELD_W / 2;
    const t = (ndcX * this.rowStart.w - this.rowStart.x) / den;
    return THREE.MathUtils.clamp(t * C.FIELD_W, 0, C.FIELD_W);
  }

  get simUnitsPerPx() { return this.worldPerPx; }

  // ── Effects ───────────────────────────────────────────────────────────────

  private spawnPart(x: number, y: number, color: RGB | THREE.Color, speed: number, size: number, life: number, up = 0) {
    const i = this.p.next;
    this.p.next = (i + 1) % MAX_PARTS;
    const a = Math.random() * Math.PI * 2;
    const s = speed * (0.35 + Math.random() * 0.65);
    this.p.pos.set([toX(x), y, (Math.random() - 0.5) * 20], i * 3);
    this.p.vel.set([Math.cos(a) * s, Math.sin(a) * s + up, (Math.random() - 0.2) * s * 0.8], i * 3);
    this.p.rot.set([Math.random() * 6, Math.random() * 6, Math.random() * 6], i * 3);
    this.p.spin.set([(Math.random() - 0.5) * 14, (Math.random() - 0.5) * 14, (Math.random() - 0.5) * 14], i * 3);
    this.p.life[i] = life;
    this.p.max[i] = life;
    this.p.size[i] = size * (0.6 + Math.random() * 0.8);
    if (Array.isArray(color)) this.col.setRGB(color[0], color[1], color[2], THREE.SRGBColorSpace);
    else this.col.copy(color);
    this.parts.setColorAt(i, this.col);
  }

  death(x: number, y: number, color: RGB) {
    for (let i = 0; i < 34; i++) this.spawnPart(x, y, color, 520, 9, 1.4 + Math.random() * 0.6, 260);
    const blue = new THREE.Color('#3f8cff');
    for (let i = 0; i < 22; i++) this.spawnPart(x, y, blue, 420, 6, 1.2 + Math.random() * 0.5, 200);
    this.ball.visible = false;
    this.ballGlow.visible = false;
    this.trail.forEach((t) => (t.visible = false));
    this.shake = this.reducedMotion ? 0 : 14;
    this.flash = 1.4;
    if (this.parts.instanceColor) this.parts.instanceColor.needsUpdate = true;
  }

  nearMiss(x: number, y: number) {
    const c = new THREE.Color('#ffe58a');
    for (let i = 0; i < 8; i++) this.spawnPart(x, y, c, 260, 3.5, 0.35 + Math.random() * 0.2, 60);
    this.flash = Math.max(this.flash, 0.35);
    if (this.parts.instanceColor) this.parts.instanceColor.needsUpdate = true;
  }

  split(x: number, y: number, color: RGB) {
    for (let i = 0; i < 14; i++) this.spawnPart(x, y, color, 300, 4, 0.45 + Math.random() * 0.25, 40);
    const c = new THREE.Color('#ffffff');
    for (let i = 0; i < 6; i++) this.spawnPart(x, y, c, 220, 2.5, 0.3, 20);
    if (this.parts.instanceColor) this.parts.instanceColor.needsUpdate = true;
  }

  levelUp() {
    this.flash = Math.max(this.flash, 0.9);
  }

  resetBall() {
    this.ball.visible = true;
    this.ballGlow.visible = true;
    this.trail.forEach((t) => (t.visible = true));
    this.trailHist = [];
  }

  // ── Per-frame sync ────────────────────────────────────────────────────────

  update(sim: Sim, dt: number) {
    this.time += dt;
    this.syncBricks(sim);
    this.syncBall(sim, dt);
    this.updateParts(dt);

    this.flash = Math.max(0, this.flash - dt * 3);
    this.hemi.intensity = 0.55 + this.flash * 0.4;
    this.ballLight.intensity = 4200 + this.flash * 5600;

    this.shake = Math.max(0, this.shake - dt * 40);
    this.camera.position.set(
      this.camBase.x + (Math.random() - 0.5) * this.shake,
      this.camBase.y + (Math.random() - 0.5) * this.shake,
      this.camBase.z,
    );
    this.camera.lookAt(this.camTarget);
  }

  private syncBricks(sim: Sim) {
    let n = 0;
    for (const b of sim.bricks) {
      if (n >= MAX_BRICKS) break;
      const wob = this.reducedMotion ? 0 : 1;
      // Drifters bank into their slide so the direction reads at a glance.
      const bank = THREE.MathUtils.clamp(-b.vx / 900, -0.18, 0.18);
      this.e.set(Math.sin(this.time * 1.7 + b.id) * 0.06 * wob, Math.sin(this.time * 1.1 + b.id * 1.7) * 0.1 * wob, bank);
      this.q.setFromEuler(this.e);
      // Wide bricks are deep as well as broad, so weight reads from any angle.
      const heft = b.w / C.BRICK_W;
      const depth = THREE.MathUtils.clamp(1 + (heft - 1) * C.BRICK_HEFT_DEPTH, 0.6, 1.3);
      this.m.compose(this.v.set(toX(b.x), b.y, 0), this.q, this.s.set(heft, b.h / C.BRICK_H, depth));
      this.bricks.setMatrixAt(n, this.m);
      this.col.setRGB(b.color[0], b.color[1], b.color[2], THREE.SRGBColorSpace).multiplyScalar(1 + b.spdNorm * 0.9);
      if (b.splitY !== null) {
        // Cracked bricks flicker white, faster as they near the burst height.
        const left = THREE.MathUtils.clamp((b.y - b.splitY) / (C.FIELD_H - b.splitY), 0, 1);
        const pulse = 0.5 + 0.5 * Math.sin(this.time * (8 + (1 - left) * 26) + b.id);
        this.col.lerp(this.white, 0.25 + 0.45 * pulse * (1 - left * 0.6));
      }
      this.bricks.setColorAt(n, this.col);

      const k = sim.mode === 'dead' ? 0 : THREE.MathUtils.clamp((b.speed - 250) / 300, 0, 1);
      const drift = sim.mode === 'dead' ? 0 : Math.abs(b.vx);
      const len = k > 0.02 || drift ? Math.max(k > 0.02 ? b.speed * 0.11 * (0.4 + 0.6 * k) : 0, drift ? 50 : 0) : 0;
      // Streaks trail opposite the direction of travel, and stay narrower and
      // dimmer than the brick so the solid shape is what the eye lands on.
      this.q.setFromAxisAngle(this.zAxis, Math.atan2(b.vx, b.speed));
      this.m.compose(this.v.set(toX(b.x), b.y + b.h / 2 - 2, -C.BRICK_DEPTH / 2), this.q, this.s.set(b.w * 0.58, len, 1));
      this.streaks.setMatrixAt(n, this.m);
      this.col.multiplyScalar(0.14 + Math.max(k, drift ? 0.6 : 0) * 0.3);
      this.streaks.setColorAt(n, this.col);
      n++;
    }
    this.bricks.count = n;
    this.streaks.count = n;
    for (const mesh of [this.bricks, this.streaks]) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
  }

  private syncBall(sim: Sim, dt: number) {
    const x = toX(sim.ballX);
    this.ballSpin -= (sim.ballVX * dt) / C.BALL_RADIUS;
    this.ball.position.set(x, C.BALL_Y, 0);
    this.ball.rotation.set(0.35, 0, this.ballSpin);
    this.ballGlow.position.set(x, C.BALL_Y, -8);
    this.shield.position.set(x, C.BALL_Y, 3);
    this.shield.visible = sim.shieldTime > 0;
    this.shield.scale.setScalar(1 + 0.18 * sim.shieldTime / C.RESPAWN_SHIELD_SECONDS);
    this.ballLight.position.set(x, C.BALL_Y + 10, 40);

    this.trailHist.unshift({ x, t: this.time });
    while (this.trailHist.length > 64) this.trailHist.pop();
    const motion = THREE.MathUtils.clamp(Math.abs(sim.ballVX) / 700, 0, 1);
    this.trailFade += (motion - this.trailFade) * Math.min(1, dt * 12);
    for (let i = 0; i < TRAIL_LEN; i++) {
      (this.trail[i].material as THREE.MeshBasicMaterial).opacity = 0.3 * (1 - i / TRAIL_LEN) * this.trailFade;
      const target = this.time - (i + 1) * 0.022;
      const h = this.trailHist.find((e) => e.t <= target) ?? this.trailHist[this.trailHist.length - 1];
      this.trail[i].position.set(h.x, C.BALL_Y, this.trail[i].position.z);
    }
  }

  private updateParts(dt: number) {
    const p = this.p;
    let any = false;
    for (let i = 0; i < MAX_PARTS; i++) {
      if (p.life[i] <= 0) continue;
      any = true;
      p.life[i] -= dt;
      const j = i * 3;
      p.vel[j + 1] += GRAVITY * dt;
      for (let k = 0; k < 3; k++) {
        p.pos[j + k] += p.vel[j + k] * dt;
        p.rot[j + k] += p.spin[j + k] * dt;
      }
      const sz = p.life[i] > 0 ? p.size[i] * Math.min(1, (p.life[i] / p.max[i]) * 2.5) : 0;
      this.e.set(p.rot[j], p.rot[j + 1], p.rot[j + 2]);
      this.m.compose(this.v.set(p.pos[j], p.pos[j + 1], p.pos[j + 2]), this.q.setFromEuler(this.e), this.s.setScalar(sz));
      this.parts.setMatrixAt(i, this.m);
    }
    if (any) this.parts.instanceMatrix.needsUpdate = true;
  }

  render() {
    this.gl.render(this.scene, this.camera);
  }
}
