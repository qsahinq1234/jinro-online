import * as THREE from "three";

export interface ScenePlayer {
  seat: number;
  name: string;
  sub: string;
  present: boolean;
  alive: boolean;
  wolfEars: boolean;
}

export const SEAT_COLORS = [
  "#f2c14e", "#6f9bf0", "#e87a7a", "#f0a8c8", "#5fc4ab",
  "#c3d2ee", "#a5cc72", "#f09a52", "#b08ae0",
];
const HAIR = [0x3a2a1c, 0x1c2440, 0x201414, 0x6b3a4a, 0x2e4a3a, 0xe8ecf4, 0x4a3418, 0x33200f, 0x2e1c4a];
const SKIN = [0xf2c9a4, 0xf6d3ae, 0xe8b48c, 0xfbe0c8, 0xd99e72, 0xfdf0e2, 0xf0c090, 0xeab088, 0xf8dcc4];

interface Avatar {
  group: THREE.Group;
  tilt: THREE.Group;
  label: THREE.Sprite;
  labelKey: string;
  ears: THREE.Group;
  mats: THREE.MeshStandardMaterial[];
  baseColors: THREE.Color[];
  fall: number;
  fallTarget: number;
  talkUntil: number;
  phase: number;
}

function drawLabel(spr: THREE.Sprite, name: string, sub: string, css: string, number: number) {
  const canvas = spr.userData.canvas as HTMLCanvasElement;
  const g = canvas.getContext("2d");
  if (!g) return;
  g.clearRect(0, 0, 320, 112);
  g.textAlign = "center";
  const font = "900 38px 'Zen Kaku Gothic New','Hiragino Kaku Gothic ProN',sans-serif";
  g.font = font;
  const nameW = g.measureText(name).width;
  const badgeD = 50, gap = 10;
  const total = badgeD + gap + nameW;
  const startX = (320 - total) / 2;
  const cx = startX + badgeD / 2;
  g.beginPath();
  g.arc(cx, 36, badgeD / 2, 0, Math.PI * 2);
  g.fillStyle = css;
  g.fill();
  g.lineWidth = 4;
  g.strokeStyle = "rgba(5,8,24,.88)";
  g.stroke();
  g.font = "900 32px 'Zen Kaku Gothic New','Hiragino Kaku Gothic ProN',sans-serif";
  g.fillStyle = "#0b1026";
  g.fillText(String(number), cx, 48);
  g.font = font;
  g.lineWidth = 8;
  g.strokeStyle = "rgba(5,8,24,.88)";
  const nameX = startX + total - nameW / 2;
  g.strokeText(name, nameX, 50);
  g.fillStyle = css;
  g.fillText(name, nameX, 50);
  if (sub) {
    g.font = "700 26px 'Zen Kaku Gothic New','Hiragino Kaku Gothic ProN',sans-serif";
    g.lineWidth = 6;
    g.strokeText(sub, 160, 94);
    g.fillStyle = "#ffe9b0";
    g.fillText(sub, 160, 94);
  }
  const tex = (spr.material as THREE.SpriteMaterial).map;
  if (tex) tex.needsUpdate = true;
}

function makeLabel(): THREE.Sprite {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 112;
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const spr = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
  spr.scale.set(2.3, 0.8, 1);
  spr.userData.canvas = canvas;
  return spr;
}

export class VillageScene {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private avatars: Avatar[] = [];
  private raf = 0;
  private clock = new THREE.Clock();
  private theta = 0.6;
  private phi = 1.02;
  private radius = 14.5;
  private lastTouch = 0;
  private dragging = false;
  private moved = 0;
  private lastX = 0;
  private lastY = 0;
  private skyCur = new THREE.Color(0x0b1026);
  private skyTarget = new THREE.Color(0x0b1026);
  private hemi: THREE.HemisphereLight;
  private moonLight: THREE.DirectionalLight;
  private fireLight: THREE.PointLight;
  private fireCones: THREE.Mesh[] = [];
  private firePts: THREE.Points;
  private fireData: Float32Array;
  private starMat: THREE.PointsMaterial;
  private selectRing: THREE.Mesh;
  private resizeObs: ResizeObserver;
  private disposed = false;
  onSelect: ((seat: number) => void) | null = null;

  constructor(private container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.1;
    container.appendChild(this.renderer.domElement);
    this.renderer.domElement.style.display = "block";
    this.renderer.domElement.style.touchAction = "none";

    this.camera = new THREE.PerspectiveCamera(46, 1, 0.1, 120);
    this.scene.background = this.skyCur;
    this.scene.fog = new THREE.Fog(0x0b1026, 26, 60);

    this.hemi = new THREE.HemisphereLight(0x8fa3d9, 0x2a2118, 0.55);
    this.scene.add(this.hemi);
    this.moonLight = new THREE.DirectionalLight(0xbdd0ff, 0.7);
    this.moonLight.position.set(-8, 14, -6);
    this.moonLight.castShadow = true;
    this.moonLight.shadow.mapSize.set(1024, 1024);
    this.scene.add(this.moonLight);
    this.fireLight = new THREE.PointLight(0xff9a3c, 60, 22, 1.8);
    this.fireLight.position.set(0, 1.4, 0);
    this.scene.add(this.fireLight);

    this.buildWorld();
    for (let i = 0; i < 9; i++) this.avatars.push(this.buildAvatar(i));

    // Bonfire particles
    const N = 90;
    this.fireData = new Float32Array(N * 4);
    const pos = new Float32Array(N * 3);
    for (let i = 0; i < N; i++) this.resetParticle(i, true);
    for (let i = 0; i < N; i++) {
      pos[i * 3] = this.fireData[i * 4] as number;
      pos[i * 3 + 1] = this.fireData[i * 4 + 1] as number;
      pos[i * 3 + 2] = this.fireData[i * 4 + 2] as number;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    this.firePts = new THREE.Points(geo, new THREE.PointsMaterial({
      color: 0xffb35c, size: 0.14, transparent: true, opacity: 0.9,
      map: this.dotTexture(), depthWrite: false, blending: THREE.AdditiveBlending,
    }));
    this.scene.add(this.firePts);

    // Stars
    const starPos = new Float32Array(500 * 3);
    for (let i = 0; i < 500; i++) {
      const a = Math.random() * Math.PI * 2;
      const e = Math.random() * Math.PI * 0.45 + 0.08;
      const r = 55;
      starPos[i * 3] = Math.cos(a) * Math.cos(e) * r;
      starPos[i * 3 + 1] = Math.sin(e) * r;
      starPos[i * 3 + 2] = Math.sin(a) * Math.cos(e) * r;
    }
    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute("position", new THREE.BufferAttribute(starPos, 3));
    this.starMat = new THREE.PointsMaterial({
      color: 0xdfe8ff, size: 0.35, transparent: true, opacity: 0.9,
      map: this.dotTexture(), depthWrite: false,
    });
    this.scene.add(new THREE.Points(starGeo, this.starMat));

    // Moon
    const moon = new THREE.Mesh(
      new THREE.SphereGeometry(2.2, 24, 24),
      new THREE.MeshBasicMaterial({ color: 0xf5ecd2 }),
    );
    moon.position.set(-26, 24, -34);
    this.scene.add(moon);

    this.selectRing = new THREE.Mesh(
      new THREE.TorusGeometry(0.85, 0.05, 10, 40),
      new THREE.MeshBasicMaterial({ color: 0xffe9b0 }),
    );
    this.selectRing.rotation.x = Math.PI / 2;
    this.selectRing.position.y = 0.06;
    this.selectRing.visible = false;
    this.scene.add(this.selectRing);

    const el = this.renderer.domElement;
    el.addEventListener("pointerdown", this.onDown);
    el.addEventListener("pointermove", this.onMove);
    el.addEventListener("pointerup", this.onUp);
    el.addEventListener("wheel", this.onWheel, { passive: false });

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(container);
    this.resize();
    this.loop();
  }

  private dotTexture(): THREE.Texture {
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const g = c.getContext("2d");
    if (g) {
      const grad = g.createRadialGradient(32, 32, 2, 32, 32, 30);
      grad.addColorStop(0, "rgba(255,255,255,1)");
      grad.addColorStop(0.4, "rgba(255,255,255,.6)");
      grad.addColorStop(1, "rgba(255,255,255,0)");
      g.fillStyle = grad;
      g.fillRect(0, 0, 64, 64);
    }
    return new THREE.CanvasTexture(c);
  }

  private resetParticle(i: number, randomY = false) {
    this.fireData[i * 4] = (Math.random() - 0.5) * 0.7;
    this.fireData[i * 4 + 1] = randomY ? Math.random() * 2.4 : 0.35;
    this.fireData[i * 4 + 2] = (Math.random() - 0.5) * 0.7;
    this.fireData[i * 4 + 3] = 0.7 + Math.random() * 1.1;
  }

  private buildWorld() {
    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(30, 48),
      new THREE.MeshStandardMaterial({ color: 0x2e4a34, roughness: 1 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    this.scene.add(ground);

    const plaza = new THREE.Mesh(
      new THREE.CircleGeometry(7.4, 48),
      new THREE.MeshStandardMaterial({ color: 0x6b5a44, roughness: 1 }),
    );
    plaza.rotation.x = -Math.PI / 2;
    plaza.position.y = 0.02;
    plaza.receiveShadow = true;
    this.scene.add(plaza);

    // Houses ring
    const wallMat = new THREE.MeshStandardMaterial({ color: 0xcbb59a, roughness: 0.9 });
    const roofMat = new THREE.MeshStandardMaterial({ color: 0x7a4a3a, roughness: 0.9 });
    const winMat = new THREE.MeshStandardMaterial({
      color: 0xffd98a, emissive: 0xffb84d, emissiveIntensity: 1.6, roughness: 0.4,
    });
    for (let i = 0; i < 7; i++) {
      const a = (i / 7) * Math.PI * 2 + 0.35;
      const house = new THREE.Group();
      const w = 2.6 + (i % 3) * 0.5;
      const body = new THREE.Mesh(new THREE.BoxGeometry(w, 2.1, 2.4), wallMat);
      body.position.y = 1.05;
      body.castShadow = true;
      house.add(body);
      const roof = new THREE.Mesh(new THREE.ConeGeometry(w * 0.78, 1.3, 4), roofMat);
      roof.position.y = 2.75;
      roof.rotation.y = Math.PI / 4;
      roof.castShadow = true;
      house.add(roof);
      const win = new THREE.Mesh(new THREE.PlaneGeometry(0.55, 0.7), winMat);
      win.position.set(-w / 4, 1.15, 1.21);
      house.add(win);
      const win2 = win.clone();
      win2.position.x = w / 4;
      house.add(win2);
      house.position.set(Math.cos(a) * 13.5, 0, Math.sin(a) * 13.5);
      house.lookAt(0, 0, 0);
      this.scene.add(house);
    }

    // Trees
    const trunkMat = new THREE.MeshStandardMaterial({ color: 0x5a4230, roughness: 1 });
    const leafMat = new THREE.MeshStandardMaterial({ color: 0x274435, roughness: 1 });
    for (let i = 0; i < 26; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = 17 + Math.random() * 11;
      const tree = new THREE.Group();
      const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.2, 1.1, 8), trunkMat);
      trunk.position.y = 0.55;
      tree.add(trunk);
      const cone = new THREE.Mesh(new THREE.ConeGeometry(1.05, 2.9, 10), leafMat);
      cone.position.y = 2.4;
      cone.castShadow = true;
      tree.add(cone);
      const s = 0.9 + Math.random() * 0.9;
      tree.scale.setScalar(s);
      tree.position.set(Math.cos(a) * r, 0, Math.sin(a) * r);
      this.scene.add(tree);
    }

    // Bonfire: stones, logs, flame cones
    const stoneMat = new THREE.MeshStandardMaterial({ color: 0x8a8f9a, roughness: 1 });
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2;
      const stone = new THREE.Mesh(new THREE.DodecahedronGeometry(0.22), stoneMat);
      stone.position.set(Math.cos(a) * 1.05, 0.14, Math.sin(a) * 1.05);
      stone.rotation.set(i, i * 2, i * 3);
      stone.castShadow = true;
      this.scene.add(stone);
    }
    const logMat = new THREE.MeshStandardMaterial({ color: 0x4a3220, roughness: 1 });
    for (let i = 0; i < 5; i++) {
      const log = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.11, 1.5, 8), logMat);
      const a = (i / 5) * Math.PI * 2;
      log.position.set(Math.cos(a) * 0.3, 0.22, Math.sin(a) * 0.3);
      log.rotation.z = Math.PI / 2.4;
      log.rotation.y = a;
      log.castShadow = true;
      this.scene.add(log);
    }
    const flameCols = [0xff7a2a, 0xffa63c, 0xffd98a];
    flameCols.forEach((col, i) => {
      const cone = new THREE.Mesh(
        new THREE.ConeGeometry(0.62 - i * 0.16, 1.5 - i * 0.28, 12),
        new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.85 - i * 0.12 }),
      );
      cone.position.y = 0.85 - i * 0.08;
      this.fireCones.push(cone);
      this.scene.add(cone);
    });
  }

  private buildAvatar(i: number): Avatar {
    const css = SEAT_COLORS[i] as string;
    const color = new THREE.Color(css);
    const group = new THREE.Group();
    const angle = (i / 9) * Math.PI * 2 + Math.PI / 2;
    const R = 5.25;
    group.position.set(Math.cos(angle) * R, 0, Math.sin(angle) * R);
    group.lookAt(0, 0, 0);
    const tilt = new THREE.Group();
    group.add(tilt);

    const cloakMat = new THREE.MeshStandardMaterial({ color, roughness: 0.85 });
    const darkMat = new THREE.MeshStandardMaterial({
      color: color.clone().multiplyScalar(0.55), roughness: 0.9,
    });
    const skinMat = new THREE.MeshStandardMaterial({ color: SKIN[i], roughness: 0.6 });
    const hairMat = new THREE.MeshStandardMaterial({ color: HAIR[i], roughness: 0.95 });

    const pts = [
      new THREE.Vector2(0.001, 0), new THREE.Vector2(0.52, 0.02),
      new THREE.Vector2(0.5, 0.35), new THREE.Vector2(0.4, 0.95),
      new THREE.Vector2(0.34, 1.3), new THREE.Vector2(0.3, 1.48),
      new THREE.Vector2(0.16, 1.6), new THREE.Vector2(0.001, 1.62),
    ];
    const body = new THREE.Mesh(new THREE.LatheGeometry(pts, 24), cloakMat);
    body.castShadow = true;
    body.userData.seat = i;
    tilt.add(body);

    const belt = new THREE.Mesh(new THREE.TorusGeometry(0.385, 0.045, 10, 28), darkMat);
    belt.rotation.x = Math.PI / 2;
    belt.position.y = 0.98;
    tilt.add(belt);
    const scarf = new THREE.Mesh(new THREE.TorusGeometry(0.21, 0.075, 10, 24), darkMat);
    scarf.rotation.x = Math.PI / 2;
    scarf.position.y = 1.52;
    tilt.add(scarf);

    for (const s of [-1, 1]) {
      const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.11, 0.72, 10), cloakMat);
      arm.position.set(s * 0.4, 1.08, 0.08);
      arm.rotation.z = s * 0.5;
      arm.rotation.x = -0.35;
      arm.castShadow = true;
      tilt.add(arm);
      const hand = new THREE.Mesh(new THREE.SphereGeometry(0.085, 12, 10), skinMat);
      hand.position.set(s * 0.56, 0.78, 0.2);
      tilt.add(hand);
    }

    const head = new THREE.Mesh(new THREE.SphereGeometry(0.34, 24, 20), skinMat);
    head.position.y = 1.92;
    head.castShadow = true;
    head.userData.seat = i;
    tilt.add(head);
    const hair = new THREE.Mesh(
      new THREE.SphereGeometry(0.365, 24, 16, 0, Math.PI * 2, 0, Math.PI * 0.55), hairMat,
    );
    hair.position.y = 1.97;
    hair.rotation.x = -0.25;
    tilt.add(hair);
    const eyeMat = new THREE.MeshBasicMaterial({ color: 0x1a1420 });
    for (const s of [-1, 1]) {
      const eye = new THREE.Mesh(new THREE.SphereGeometry(0.035, 10, 10), eyeMat);
      eye.position.set(s * 0.12, 1.94, 0.315);
      tilt.add(eye);
    }

    // Wolf ears + tail (shown only to wolves / after reveal)
    const ears = new THREE.Group();
    const earMat = new THREE.MeshStandardMaterial({ color: 0x4a4f63, roughness: 0.9 });
    for (const s of [-1, 1]) {
      const ear = new THREE.Mesh(new THREE.ConeGeometry(0.11, 0.34, 8), earMat);
      ear.position.set(s * 0.2, 2.34, 0);
      ear.rotation.z = -s * 0.25;
      ears.add(ear);
    }
    const tail = new THREE.Mesh(new THREE.ConeGeometry(0.16, 0.85, 10), earMat);
    tail.position.set(0, 0.65, -0.55);
    tail.rotation.x = 2.2;
    ears.add(tail);
    ears.visible = false;
    tilt.add(ears);

    const label = makeLabel();
    label.position.y = 2.85;
    group.add(label);

    this.scene.add(group);
    const mats = [cloakMat, darkMat, skinMat, hairMat];
    return {
      group, tilt, label, labelKey: "", ears, mats,
      baseColors: mats.map((m) => m.color.clone()),
      fall: 0, fallTarget: 0, talkUntil: 0, phase: Math.random() * Math.PI * 2,
    };
  }

  update(players: ScenePlayer[], isNight: boolean, selected: number, talkingSeat: number | null) {
    this.skyTarget.set(isNight ? 0x0b1026 : 0x7fb2e0);
    const bySeat = new Map(players.map((p) => [p.seat, p]));
    for (let i = 0; i < 9; i++) {
      const av = this.avatars[i] as Avatar;
      const p = bySeat.get(i);
      const present = p?.present ?? false;
      av.group.visible = true;
      const name = present ? (p?.name ?? "") : "空席";
      const sub = present ? (p?.sub ?? "") : "";
      const key = `${name}|${sub}|${present}|${p?.alive}`;
      if (key !== av.labelKey) {
        av.labelKey = key;
        drawLabel(av.label, name, sub, present ? (SEAT_COLORS[i] as string) : "#8a90a8", i + 1);
      }
      av.ears.visible = present && (p?.wolfEars ?? false);
      av.fallTarget = present && p && !p.alive ? 1 : 0;
      const ghost = !present;
      av.mats.forEach((m, mi) => {
        m.transparent = ghost;
        m.opacity = ghost ? 0.25 : 1;
        const base = av.baseColors[mi] as THREE.Color;
        if (present && p && !p.alive) m.color.copy(base).lerp(new THREE.Color(0x555a66), 0.72);
        else m.color.copy(base);
      });
      if (talkingSeat === i) av.talkUntil = performance.now() + 1400;
    }
    if (selected >= 0) {
      const av = this.avatars[selected] as Avatar;
      this.selectRing.position.x = av.group.position.x;
      this.selectRing.position.z = av.group.position.z;
      this.selectRing.visible = true;
    } else {
      this.selectRing.visible = false;
    }
  }

  private onDown = (e: PointerEvent) => {
    this.dragging = true;
    this.moved = 0;
    this.lastX = e.clientX;
    this.lastY = e.clientY;
    this.lastTouch = performance.now();
  };
  private onMove = (e: PointerEvent) => {
    if (!this.dragging) return;
    const dx = e.clientX - this.lastX;
    const dy = e.clientY - this.lastY;
    this.moved += Math.abs(dx) + Math.abs(dy);
    this.theta -= dx * 0.006;
    this.phi = Math.min(1.35, Math.max(0.55, this.phi - dy * 0.004));
    this.lastX = e.clientX;
    this.lastY = e.clientY;
    this.lastTouch = performance.now();
  };
  private onUp = (e: PointerEvent) => {
    this.dragging = false;
    this.lastTouch = performance.now();
    if (this.moved > 8 || !this.onSelect) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, this.camera);
    const targets: THREE.Object3D[] = [];
    this.avatars.forEach((av) => av.tilt.children.forEach((c) => {
      if (c.userData.seat != null) targets.push(c);
    }));
    const hit = ray.intersectObjects(targets, false)[0];
    if (hit) this.onSelect(hit.object.userData.seat as number);
  };
  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    this.radius = Math.min(22, Math.max(9, this.radius + e.deltaY * 0.02));
    this.lastTouch = performance.now();
  };

  private resize() {
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.fov = w < h ? 58 : 46;
    this.camera.updateProjectionMatrix();
  }

  private loop = () => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.loop);
    try {
      const dt = Math.min(this.clock.getDelta(), 0.05);
      const t = this.clock.elapsedTime;
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (!this.dragging && !reduced && performance.now() - this.lastTouch > 4000) {
        this.theta += dt * 0.05;
      }
      this.camera.position.set(
        Math.sin(this.phi) * Math.sin(this.theta) * this.radius,
        Math.cos(this.phi) * this.radius + 1.2,
        Math.sin(this.phi) * Math.cos(this.theta) * this.radius,
      );
      this.camera.lookAt(0, 1.3, 0);

      this.skyCur.lerp(this.skyTarget, Math.min(1, dt * 1.6));
      (this.scene.background as THREE.Color).copy(this.skyCur);
      (this.scene.fog as THREE.Fog).color.copy(this.skyCur);
      const nightness = 1 - Math.min(1, Math.max(0, (this.skyCur.r - 0.04) / 0.45));
      this.hemi.intensity = 0.35 + (1 - nightness) * 0.75;
      this.moonLight.intensity = 0.55 + (1 - nightness) * 1.5;
      this.starMat.opacity = nightness * 0.95;
      this.fireLight.intensity = 46 + Math.sin(t * 11) * 7 + Math.sin(t * 23 + 1) * 5;

      this.fireCones.forEach((cone, i) => {
        const s = 1 + Math.sin(t * (9 + i * 3) + i * 2) * 0.13;
        cone.scale.set(s, 1 + Math.sin(t * (12 + i * 2)) * 0.16, s);
        cone.rotation.y = t * (1.2 + i * 0.5);
      });
      const pos = this.firePts.geometry.getAttribute("position") as THREE.BufferAttribute;
      for (let i = 0; i < pos.count; i++) {
        let y = this.fireData[i * 4 + 1] as number;
        y += dt * (this.fireData[i * 4 + 3] as number);
        if (y > 2.8) { this.resetParticle(i); y = this.fireData[i * 4 + 1] as number; }
        this.fireData[i * 4 + 1] = y;
        pos.setXYZ(i,
          (this.fireData[i * 4] as number) + Math.sin(t * 3 + i) * 0.08 * y,
          y,
          this.fireData[i * 4 + 2] as number);
      }
      pos.needsUpdate = true;

      const nowMs = performance.now();
      this.avatars.forEach((av) => {
        av.fall += (av.fallTarget - av.fall) * Math.min(1, dt * 3.2);
        av.tilt.rotation.x = -av.fall * (Math.PI / 2.15);
        av.tilt.position.y = av.fall * 0.25;
        const talking = nowMs < av.talkUntil && av.fallTarget === 0;
        const bob = av.fallTarget === 0 && !reduced
          ? Math.sin(t * (talking ? 7 : 1.8) + av.phase) * (talking ? 0.07 : 0.025)
          : 0;
        av.group.position.y = bob;
      });
      if (this.selectRing.visible) {
        const s = 1 + Math.sin(t * 5) * 0.07;
        this.selectRing.scale.set(s, s, 1);
      }
      this.renderer.render(this.scene, this.camera);
    } catch {
      /* keep the loop alive */
    }
  };

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.resizeObs.disconnect();
    const el = this.renderer.domElement;
    el.removeEventListener("pointerdown", this.onDown);
    el.removeEventListener("pointermove", this.onMove);
    el.removeEventListener("pointerup", this.onUp);
    el.removeEventListener("wheel", this.onWheel);
    this.renderer.dispose();
    el.remove();
  }
}
