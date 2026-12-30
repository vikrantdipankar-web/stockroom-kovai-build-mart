import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { GlassFanFallback } from "./GlassFanFallback";

const CARD_SOURCES = [
  "/showcase/card-3.svg",
  "/showcase/card-2.svg",
  "/showcase/card-1.svg",
];

function hasWebGL(): boolean {
  try {
    const canvas = document.createElement("canvas");
    return Boolean(canvas.getContext("webgl2") || canvas.getContext("webgl"));
  } catch {
    return false;
  }
}

function createRoundedCardGeometry(w: number, h: number, r: number, depth: number) {
  const shape = new THREE.Shape();
  const x = -w / 2;
  const y = -h / 2;
  shape.moveTo(x + r, y);
  shape.lineTo(x + w - r, y);
  shape.quadraticCurveTo(x + w, y, x + w, y + r);
  shape.lineTo(x + w, y + h - r);
  shape.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  shape.lineTo(x + r, y + h);
  shape.quadraticCurveTo(x, y + h, x, y + h - r);
  shape.lineTo(x, y + r);
  shape.quadraticCurveTo(x, y, x + r, y);

  return new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: true,
    bevelThickness: 0.024,
    bevelSize: 0.024,
    bevelSegments: 4,
    curveSegments: 16,
  });
}

export default function GlassFanHero() {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [fallback, setFallback] = useState(false);

  useEffect(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced || !hasWebGL()) {
      setFallback(true);
      return;
    }

    const host = hostRef.current;
    if (!host) return;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 50);
    camera.position.set(0, 0, 5.4);

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      powerPreference: "high-performance",
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.15;
    host.appendChild(renderer.domElement);

    const pmrem = new THREE.PMREMGenerator(renderer);
    const roomEnv = new RoomEnvironment();
    const envRT = pmrem.fromScene(roomEnv, 0.04);
    scene.environment = envRT.texture;
    roomEnv.dispose();

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.3);
    keyLight.position.set(5, 6, 7);
    const rimLight = new THREE.DirectionalLight(0x60a5fa, 2.0);
    rimLight.position.set(-6, 2, -4);
    const sweepLight = new THREE.PointLight(0x93c5fd, 5.5, 14, 1.5);
    sweepLight.position.set(-2.2, 1.6, 3.0);
    scene.add(keyLight, rimLight, sweepLight);

    const fanGroup = new THREE.Group();
    scene.add(fanGroup);

    // Larger cards for stronger visual presence in the hero
    const cardW = 3.55;
    const cardH = 2.33;
    const cardDepth = 0.085;
    const bodyGeo = createRoundedCardGeometry(cardW, cardH, 0.18, cardDepth);
    bodyGeo.center();
    const faceGeo = new THREE.PlaneGeometry(cardW - 0.16, cardH - 0.16);
    const edgeGeo = new THREE.EdgesGeometry(bodyGeo, 24);
    const faceZ = cardDepth / 2 + 0.024 + 0.005;

    const loader = new THREE.TextureLoader();
    const maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    const disposables: Array<{ dispose: () => void }> = [bodyGeo, faceGeo, edgeGeo];

    const backMat = new THREE.MeshStandardMaterial({
      color: 0x0b1220,
      metalness: 0.4,
      roughness: 0.3,
      envMapIntensity: 0.7,
    });
    disposables.push(backMat);

    const configs = [
      { x: -0.62, y: -0.26, z: -0.68, ry: -0.22, rz: 0.08 },
      { x: 0.0, y: 0.0, z: 0.0, ry: -0.1, rz: 0.02 },
      { x: 0.62, y: 0.26, z: 0.68, ry: 0.02, rz: -0.02 },
    ];

    const cards: THREE.Group[] = [];
    const pickTargets: THREE.Mesh[] = [];
    let selectedIdx: number | null = null;

    configs.forEach((cfg, idx) => {
      const card = new THREE.Group();
      card.position.set(cfg.x, cfg.y, cfg.z);
      card.rotation.set(0.03, cfg.ry, cfg.rz);
      card.userData.cardIndex = idx;

      const glassMat = new THREE.MeshPhysicalMaterial({
        color: 0x1d4ed8,
        metalness: 0.1,
        roughness: 0.05,
        clearcoat: 1,
        clearcoatRoughness: 0.04,
        reflectivity: 1,
        ior: 1.5,
        envMapIntensity: 1.9,
        transparent: true,
        opacity: 0.48,
      });
      const bodyMesh = new THREE.Mesh(bodyGeo, glassMat);
      bodyMesh.userData.cardIndex = idx;
      card.add(bodyMesh);
      pickTargets.push(bodyMesh);

      const tex = loader.load(CARD_SOURCES[idx]);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = maxAniso;
      const faceMat = new THREE.MeshBasicMaterial({
        map: tex,
        toneMapped: false,
      });
      const faceMesh = new THREE.Mesh(faceGeo, faceMat);
      faceMesh.position.z = faceZ;
      faceMesh.userData.cardIndex = idx;
      card.add(faceMesh);
      pickTargets.push(faceMesh);

      const backMesh = new THREE.Mesh(faceGeo, backMat);
      backMesh.position.z = -faceZ;
      backMesh.rotation.y = Math.PI;
      backMesh.userData.cardIndex = idx;
      card.add(backMesh);

      const edgeMat = new THREE.LineBasicMaterial({
        color: idx === 2 ? 0xbfdbfe : 0x60a5fa,
        transparent: true,
        opacity: idx === 2 ? 0.92 : 0.55,
      });
      card.add(new THREE.LineSegments(edgeGeo, edgeMat));

      disposables.push(glassMat, tex, faceMat, edgeMat);
      fanGroup.add(card);
      cards.push(card);
    });

    // Tighter camera distance so the enlarged stack fills the right side cleanly
    const resize = () => {
      const w = host.clientWidth || 560;
      const h = host.clientHeight || 480;
      const aspect = w / h;
      camera.aspect = aspect;

      const fovRad = THREE.MathUtils.degToRad(camera.fov);
      const tanHalfV = Math.tan(fovRad / 2);
      const tanHalfH = tanHalfV * aspect;
      const distV = 1.62 / tanHalfV;
      const distH = 2.45 / tanHalfH;
      camera.position.z = Math.max(distV, distH) * 0.92;
      camera.updateProjectionMatrix();

      renderer.setSize(w, h, false);
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(host);

    const raycaster = new THREE.Raycaster();
    const pointerNdc = new THREE.Vector2();

    let hoverX = 0;
    let hoverY = 0;
    let isDragging = false;
    let pointerDownX = 0;
    let pointerDownY = 0;
    let lastClientX = 0;
    let lastClientY = 0;
    let dragRotY = 0;
    let dragRotX = 0;
    let velY = 0;
    let velX = 0;

    const pickCard = (clientX: number, clientY: number) => {
      const rect = renderer.domElement.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointerNdc, camera);
      const hits = raycaster.intersectObjects(pickTargets, false);
      if (hits.length > 0) {
        const hitIdx = hits[0].object.userData.cardIndex as number;
        selectedIdx = selectedIdx === hitIdx ? null : hitIdx;
        if (selectedIdx !== null) {
          // Gently reset manual spin so the picked card faces straight at the viewer
          dragRotY = 0;
          dragRotX = 0;
          velX = 0;
          velY = 0;
        }
      } else {
        selectedIdx = null;
      }
    };

    const onWindowPointerMove = (e: PointerEvent) => {
      if (isDragging) {
        const dx = e.clientX - lastClientX;
        const dy = e.clientY - lastClientY;
        lastClientX = e.clientX;
        lastClientY = e.clientY;
        velY = dx * 0.0085;
        velX = dy * 0.005;
        dragRotY += velY;
        dragRotX = THREE.MathUtils.clamp(dragRotX + velX, -0.55, 0.55);
        return;
      }
      hoverX = e.clientX / (window.innerWidth || 1) - 0.5;
      hoverY = e.clientY / (window.innerHeight || 1) - 0.5;
    };

    const onPointerDown = (e: PointerEvent) => {
      isDragging = true;
      pointerDownX = e.clientX;
      pointerDownY = e.clientY;
      lastClientX = e.clientX;
      lastClientY = e.clientY;
      velX = 0;
      velY = 0;
      host.setPointerCapture?.(e.pointerId);
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!isDragging) return;
      isDragging = false;
      host.releasePointerCapture?.(e.pointerId);

      // Short press (< 6px move) = pick / inspect card
      const moved = Math.hypot(e.clientX - pointerDownX, e.clientY - pointerDownY);
      if (moved < 6) {
        pickCard(e.clientX, e.clientY);
      }
    };

    window.addEventListener("pointermove", onWindowPointerMove, { passive: true });
    host.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);

    let visible = true;
    let rafId = 0;
    const clock = new THREE.Clock();

    const renderLoop = () => {
      if (!visible) return;
      const t = clock.getElapsedTime();

      if (!isDragging) {
        dragRotY += velY;
        dragRotX = THREE.MathUtils.clamp(dragRotX + velX, -0.55, 0.55);
        velY *= 0.94;
        velX *= 0.92;
      }

      const swayScale = selectedIdx === null ? 1 : 0.2;
      const idleY = Math.sin(t * 0.55) * 0.18 * swayScale;
      const idleX = Math.cos(t * 0.42) * 0.04 * swayScale;
      fanGroup.rotation.y +=
        (dragRotY + idleY + hoverX * 0.3 * swayScale - fanGroup.rotation.y) * 0.08;
      fanGroup.rotation.x +=
        (dragRotX + idleX - hoverY * 0.14 * swayScale - fanGroup.rotation.x) * 0.08;

      sweepLight.position.x = Math.sin(t * 0.7) * 2.8 + hoverX * 3.0;
      sweepLight.position.y = Math.cos(t * 0.5) * 1.4 - hoverY * 1.8;

      cards.forEach((card, idx) => {
        const cfg = configs[idx];
        const bob = Math.sin(t * 0.85 + idx * 0.7) * 0.04;

        let targetX = cfg.x;
        let targetY = cfg.y + bob;
        let targetZ = cfg.z;
        let targetRy = cfg.ry;
        let targetRz = cfg.rz;
        let targetScale = 1;

        if (selectedIdx !== null) {
          if (idx === selectedIdx) {
            targetX = 0;
            targetY = 0;
            targetZ = 1.45;
            targetRy = 0;
            targetRz = 0;
            targetScale = 1.12;
          } else {
            const side = idx < selectedIdx ? -1 : 1;
            targetX = side * 2.25;
            targetY = side * -0.18 + bob * 0.5;
            targetZ = -1.35;
            targetRy = side * -0.35;
            targetRz = side * 0.08;
            targetScale = 0.78;
          }
        }

        card.position.x += (targetX - card.position.x) * 0.1;
        card.position.y += (targetY - card.position.y) * 0.1;
        card.position.z += (targetZ - card.position.z) * 0.1;
        card.rotation.y += (targetRy - card.rotation.y) * 0.1;
        card.rotation.z += (targetRz - card.rotation.z) * 0.1;
        const s = card.scale.x + (targetScale - card.scale.x) * 0.1;
        card.scale.set(s, s, s);
      });

      renderer.render(scene, camera);
      rafId = window.requestAnimationFrame(renderLoop);
    };

    const io = new IntersectionObserver(
      (entries) => {
        visible = Boolean(entries[0]?.isIntersecting);
        window.cancelAnimationFrame(rafId);
        if (visible) {
          clock.getDelta();
          rafId = window.requestAnimationFrame(renderLoop);
        }
      },
      { threshold: 0.05 }
    );
    io.observe(host);
    rafId = window.requestAnimationFrame(renderLoop);

    return () => {
      window.cancelAnimationFrame(rafId);
      io.disconnect();
      ro.disconnect();
      window.removeEventListener("pointermove", onWindowPointerMove);
      host.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      disposables.forEach((d) => d.dispose());
      envRT.dispose();
      pmrem.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === host) {
        host.removeChild(renderer.domElement);
      }
    };
  }, []);

  if (fallback) {
    return <GlassFanFallback />;
  }

  return (
    <div
      ref={hostRef}
      className="fan-canvas-host"
      title="Click any card to inspect • Drag to revolve"
      aria-label="Interactive 3D StockRoom preview cards — click a card to pull it forward or drag to revolve"
    />
  );
}
