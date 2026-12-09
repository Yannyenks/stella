import { useMemo, useRef } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';

/** Une étoile du ciel : un agent. Aucune dépendance à la plateforme : la vue reste mesurable seule. */
export type Star = {
  id: string;
  label: string;
  color: string;
  /** active | waiting | failed | idle | done */
  state: 'active' | 'waiting' | 'failed' | 'idle' | 'done';
  intent: string;
};
export type Link = [string, string];

const STATE_COLOR: Partial<Record<Star['state'], string>> = { waiting: '#facc15', failed: '#f87171' };

/** Place les étoiles sur une spirale douce (dorée), stable d'un rendu à l'autre. */
function layout(count: number) {
  const golden = Math.PI * (3 - Math.sqrt(5));
  return Array.from({ length: count }, (_, i) => {
    const r = 1.4 + 0.75 * Math.sqrt(i);
    const a = i * golden;
    return new THREE.Vector3(Math.cos(a) * r, Math.sin(a) * r * 0.62, (i % 3) * 0.35 - 0.35);
  });
}

/** Texture de halo (dégradé radial) partagée par toutes les étoiles. */
function useGlowTexture() {
  return useMemo(() => {
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.18, 'rgba(255,255,255,0.75)');
    g.addColorStop(0.45, 'rgba(255,255,255,0.18)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    return texture;
  }, []);
}

function Background({ calm }: { calm: boolean }) {
  const ref = useRef<THREE.Points>(null);
  const geometry = useMemo(() => {
    const n = 1600;
    const positions = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const r = 14 + Math.random() * 20;
      const t = Math.random() * Math.PI * 2;
      const p = Math.acos(2 * Math.random() - 1);
      positions.set([r * Math.sin(p) * Math.cos(t), r * Math.sin(p) * Math.sin(t), r * Math.cos(p) - 10], i * 3);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    return g;
  }, []);
  useFrame((_, dt) => {
    if (!calm && ref.current) ref.current.rotation.z += dt * 0.004;
  });
  return (
    <points ref={ref} geometry={geometry}>
      <pointsMaterial size={0.06} color="#b9a3ff" transparent opacity={0.55} sizeAttenuation depthWrite={false} />
    </points>
  );
}

function StarMesh({
  star,
  position,
  glow,
  calm,
  selected,
  onPick,
  getLabel,
}: {
  star: Star;
  position: THREE.Vector3;
  glow: THREE.Texture;
  calm: boolean;
  selected: boolean;
  onPick: (id: string) => void;
  getLabel: () => HTMLDivElement | null | undefined;
}) {
  const core = useRef<THREE.Mesh>(null);
  const halo = useRef<THREE.Sprite>(null);
  const { camera, size } = useThree();
  const color = useMemo(() => new THREE.Color(STATE_COLOR[star.state] ?? star.color), [star.state, star.color]);
  const phase = useMemo(() => Math.random() * Math.PI * 2, []);
  const projected = useMemo(() => new THREE.Vector3(), []);

  useFrame(({ clock }) => {
    const t = clock.elapsedTime;
    const speed = star.state === 'active' ? 3.2 : star.state === 'waiting' ? 5 : 1.1;
    const amp = calm ? 0 : star.state === 'idle' || star.state === 'done' ? 0.05 : 0.18;
    const pulse = 1 + Math.sin(t * speed + phase) * amp;
    if (halo.current) halo.current.scale.setScalar((selected ? 2.4 : 1.8) * pulse);
    if (core.current) core.current.scale.setScalar(selected ? 1.3 : 1);
    // Étiquette HTML positionnée sans nouveau rendu React.
    const label = getLabel();
    if (label) {
      projected.copy(position).project(camera);
      label.style.transform = `translate(-50%, 0) translate(${((projected.x + 1) / 2) * size.width}px, ${((1 - projected.y) / 2) * size.height + 22}px)`;
    }
  });

  return (
    <group position={position}>
      <sprite ref={halo} onClick={(e) => (e.stopPropagation(), onPick(star.id))}>
        <spriteMaterial map={glow} color={color} transparent depthWrite={false} blending={THREE.AdditiveBlending} opacity={star.state === 'done' ? 0.45 : 0.95} />
      </sprite>
      <mesh ref={core} onClick={(e) => (e.stopPropagation(), onPick(star.id))}>
        <sphereGeometry args={[0.16, 24, 24]} />
        <meshBasicMaterial color={color.clone().lerp(new THREE.Color('#ffffff'), 0.55)} />
      </mesh>
    </group>
  );
}

function Links({ links, positions, calm }: { links: Array<[THREE.Vector3, THREE.Vector3]>; positions: number; calm: boolean }) {
  const material = useRef<THREE.LineBasicMaterial>(null);
  const geometry = useMemo(() => {
    const pts = new Float32Array(links.length * 6);
    links.forEach(([a, b], i) => pts.set([a.x, a.y, a.z, b.x, b.y, b.z], i * 6));
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pts, 3));
    return g;
  }, [links]);
  useFrame(({ clock }) => {
    if (material.current) material.current.opacity = calm ? 0.45 : 0.3 + 0.25 * Math.sin(clock.elapsedTime * 2);
  });
  if (!links.length || !positions) return null;
  return (
    <lineSegments geometry={geometry}>
      <lineBasicMaterial ref={material} color="#c4a8ff" transparent blending={THREE.AdditiveBlending} depthWrite={false} />
    </lineSegments>
  );
}

/** Caméra : légère dérive, puis zoom fluide sur l'étoile choisie. */
function Rig({ target, calm }: { target: THREE.Vector3 | null; calm: boolean }) {
  const { camera } = useThree();
  const goal = useMemo(() => new THREE.Vector3(), []);
  const look = useMemo(() => new THREE.Vector3(), []);
  useFrame(({ clock }, dt) => {
    const t = clock.elapsedTime;
    if (target) goal.set(target.x, target.y, target.z + 3.2);
    else goal.set(calm ? 0 : Math.sin(t * 0.08) * 0.6, calm ? 0 : Math.cos(t * 0.06) * 0.35, 9);
    const k = 1 - Math.exp(-dt * 3.5);
    camera.position.lerp(goal, k);
    look.lerp(target ?? new THREE.Vector3(0, 0, 0), k);
    camera.lookAt(look);
  });
  return null;
}

/** Compteur d'images par seconde (lu par le test de performance et l'indicateur discret). */
function FpsProbe({ onSample }: { onSample?: (fps: number) => void }) {
  const frames = useRef(0);
  const since = useRef(performance.now());
  useFrame(() => {
    frames.current++;
    const now = performance.now();
    if (now - since.current >= 1000) {
      const fps = (frames.current * 1000) / (now - since.current);
      frames.current = 0;
      since.current = now;
      const w = window as unknown as { __stellaFps?: number[] };
      (w.__stellaFps ??= []).push(fps);
      if (w.__stellaFps.length > 120) w.__stellaFps.shift();
      onSample?.(fps);
    }
  });
  return null;
}

export default function Ciel({
  stars,
  links,
  selected,
  onSelect,
  calm = false,
  onFps,
}: {
  stars: Star[];
  links: Link[];
  selected: string | null;
  onSelect: (id: string) => void;
  /** Animations réduites (préférence du système). */
  calm?: boolean;
  onFps?: (fps: number) => void;
}) {
  const glow = useGlowTexture();
  const positions = useMemo(() => layout(stars.length), [stars.length]);
  const index = useMemo(() => new Map(stars.map((s, i) => [s.id, i])), [stars]);
  const segments = useMemo(
    () =>
      links
        .map(([a, b]) => [index.get(a), index.get(b)] as const)
        .filter((p): p is readonly [number, number] => p[0] != null && p[1] != null)
        .map(([a, b]) => [positions[a], positions[b]] as [THREE.Vector3, THREE.Vector3]),
    [links, index, positions],
  );
  const labels = useRef(new Map<string, HTMLDivElement | null>());
  const target = selected != null && index.has(selected) ? positions[index.get(selected)!] : null;

  return (
    <div className="cst-sky">
      <Canvas
        dpr={[1, 2]}
        gl={{ antialias: true, powerPreference: 'high-performance', alpha: false }}
        camera={{ position: [0, 0, 9], fov: 50 }}
        onCreated={({ gl }) => gl.setClearColor('#07030f')}
        onPointerMissed={() => selected && onSelect('')}
      >
        <fog attach="fog" args={['#07030f', 12, 34]} />
        <Background calm={calm} />
        <Links links={segments} positions={positions.length} calm={calm} />
        {stars.map((s, i) => (
          <StarMesh
            key={s.id}
            star={s}
            position={positions[i]}
            glow={glow}
            calm={calm}
            selected={selected === s.id}
            onPick={onSelect}
            getLabel={() => labels.current.get(s.id)}
          />
        ))}
        <Rig target={target} calm={calm} />
        <FpsProbe onSample={onFps} />
      </Canvas>
      <div className="cst-sky-labels" aria-hidden="true">
        {stars.map((s) => (
          <div
            key={s.id}
            ref={(el) => {
              if (el) labels.current.set(s.id, el);
              else labels.current.delete(s.id);
            }}
            data-star={s.id}
            className={`cst-sky-label is-${s.state}`}
          >
            <strong>{s.label}</strong>
            <span>{s.intent}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
