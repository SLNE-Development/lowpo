import { Plus, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { selectDocState, useApp } from '../app/store';
import { deformations, deformEnds, displaceDirections, displacePatterns, forwardAxes, latticeInterpolations, projections, solidifySides, type AxisName, type Modifier, type Vec3 } from '../core/types';
import { useT } from '../i18n';
import { PickMenu, Segmented, Switch } from './controls';
import { useLengthUnit } from './numberFormat';
import { ScrubField } from './ScrubField';

// The fields of the modifier types that are plain lists of numbers, choices and switches.

export const axes = [
  { key: 'x', label: 'X', color: 'var(--axis-x)' },
  { key: 'y', label: 'Y', color: 'var(--axis-y)' },
  { key: 'z', label: 'Z', color: 'var(--axis-z)' },
] as const;

export function Row({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[calc(4.5rem*var(--font-scale))_minmax(0,1fr)] items-center gap-2">
      <span className="truncate text-[calc(12px*var(--font-scale))] text-dim">{title}</span>
      {children}
    </div>
  );
}

type Change = Record<string, unknown>;
export interface FieldActions {
  update(change: Change): void;
  scrub(change: (value: number) => Change): { onCommit(value: number): void; onScrub(value: number): void; onScrubEnd(): void };
}

function Vector({ title, unit, value, length = false, step, min, max, integer, onChange, scrub }: { title: string; unit?: string; value: Vec3; length?: boolean; step: number; min?: number; max?: number; integer?: boolean; onChange(value: Vec3): Change; scrub: FieldActions['scrub'] }) {
  return (
    <div role="group" aria-label={title}>
      <div className="mb-1 flex items-baseline gap-1.5 text-[calc(12px*var(--font-scale))]">
        <span className="text-dim">{title}</span>
        {unit && <span className="text-faint">{unit}</span>}
      </div>
      <div className="grid grid-cols-3 gap-1">
        {axes.map((axis, i) => (
          <ScrubField
            key={axis.key}
            label={axis.label}
            ariaLabel={`${title} ${axis.label}`}
            color={axis.color}
            value={value[i]}
            length={length}
            step={step}
            min={min}
            max={max}
            integer={integer}
            {...scrub((v) => onChange(value.map((old, j) => (j === i ? v : old)) as unknown as Vec3))}
          />
        ))}
      </div>
    </div>
  );
}

export function Toggle({ title, checked, onChange }: { title: string; checked: boolean; onChange(checked: boolean): void }) {
  return (
    <div className="flex h-7 items-center justify-between gap-2">
      <span className="truncate text-[calc(12px*var(--font-scale))] text-dim">{title}</span>
      <Switch label={title} checked={checked} onChange={onChange} />
    </div>
  );
}

const WHOLE = '\u0000whole';

/** Which part of the mesh a modifier works on: a named selection of the object, or all of it. */
function SelectionRow({ objectId, value, update }: { objectId: string; value: string | null; update: FieldActions['update'] }) {
  const selections = useApp((s) => selectDocState(s).objects[objectId]?.mesh.selections);
  const t = useT().modifiers.fields;
  if (!selections && value === null) return null;
  const names = [...new Set([...Object.keys(selections ?? {}), ...(value === null ? [] : [value])])];
  return (
    <Row title={t.selection}>
      <PickMenu label={t.selection} value={value ?? WHOLE} placeholder={t.wholeMesh} options={[{ value: WHOLE, title: t.wholeMesh }, ...names.map((name) => ({ value: name, title: name }))]} onChange={(name) => update({ selection: name === WHOLE ? null : name })} />
    </Row>
  );
}

export function TargetRow({ objectId, value, update }: { objectId: string; value: string | null; update: FieldActions['update'] }) {
  const order = useApp((s) => selectDocState(s).order);
  const objects = useApp((s) => selectDocState(s).objects);
  const t = useT().modifiers;
  const options = order.filter((id) => id !== objectId).map((id) => ({ value: id, title: objects[id].name }));
  return (
    <Row title={t.target}>
      <PickMenu label={t.target} value={value} placeholder={options.length ? t.pickTarget : t.noTarget} options={options} onChange={(targetId) => update({ targetId })} />
    </Row>
  );
}

/** One point of the lattice at a time: its place in the grid, and how far it is moved. */
function LatticeHandles({ modifier, update, scrub }: { modifier: Extract<Modifier, { type: 'lattice' }> } & FieldActions) {
  const t = useT().modifiers.fields;
  const unit = useLengthUnit();
  const [picked, setPicked] = useState<Vec3>([0, 0, 0]);
  const at = picked.map((v, i) => Math.min(v, modifier.divisions[i] - 1)) as unknown as Vec3;
  const same = (h: (typeof modifier.handles)[number]) => h.at.every((v, i) => v === at[i]);
  const offset = modifier.handles.find(same)?.offset ?? [0, 0, 0];
  const pick = { onCommit: () => {}, onScrub: () => {}, onScrubEnd: () => {} };
  return (
    <>
      <Vector
        title={t.handle}
        value={at}
        step={0.05}
        min={0}
        max={15}
        integer
        onChange={(value) => ({ value })}
        scrub={(change) => {
          const set = (v: number) => setPicked((change(v).value as Vec3).map((n, i) => Math.max(0, Math.min(modifier.divisions[i] - 1, Math.round(n)))) as unknown as Vec3);
          return { ...pick, onCommit: set, onScrub: set };
        }}
      />
      <Vector title={t.handleOffset} unit={unit} value={offset} length step={0.01} onChange={(value) => ({ handles: [...modifier.handles.filter((h) => !same(h)), ...(value.some((v) => v !== 0) ? [{ at, offset: value }] : [])] })} scrub={scrub} />
      {modifier.handles.length > 0 && (
        <button className="h-6 self-start rounded-md px-2 text-[calc(12px*var(--font-scale))] text-dim ring-1 ring-line ring-inset hover:text-text" onClick={() => update({ handles: [] })}>
          {t.resetHandles}
        </button>
      )}
    </>
  );
}

function CurvePoints({ points, update, scrub }: { points: readonly Vec3[] } & FieldActions) {
  const t = useT().modifiers.fields;
  const unit = useLengthUnit();
  const button = 'flex size-6 items-center justify-center rounded text-dim hover:bg-raised hover:text-text disabled:pointer-events-none disabled:text-faint/50';
  const add = () => {
    const [a, b] = points.slice(-2);
    update({ points: [...points, b.map((v, i) => 2 * v - a[i])] });
  };
  return (
    <div role="group" aria-label={t.points} className="flex flex-col gap-1.5">
      {points.map((point, n) => (
        <div key={n} className="flex items-end gap-1">
          <div className="min-w-0 flex-1">
            <Vector title={t.point(n + 1)} unit={unit} value={point} length step={0.01} onChange={(value) => ({ points: points.map((old, i) => (i === n ? value : old)) })} scrub={scrub} />
          </div>
          <button aria-label={t.removePoint(n + 1)} className={button} disabled={points.length <= 2} onClick={() => update({ points: points.filter((_, i) => i !== n) })}>
            <X size={13} />
          </button>
        </div>
      ))}
      <button className="flex h-6 items-center gap-1 self-start rounded-md px-2 text-[calc(12px*var(--font-scale))] text-dim ring-1 ring-line ring-inset hover:text-text" onClick={add}>
        <Plus size={13} />
        {t.addPoint}
      </button>
    </div>
  );
}

type Listed = Exclude<Modifier['type'], 'mirror' | 'subdivision' | 'array' | 'boolean'>;

export function ModifierFields({ objectId, modifier, update, scrub }: { objectId: string; modifier: Extract<Modifier, { type: Listed }> } & FieldActions) {
  const all = useT().modifiers;
  const t = all.fields;
  const unit = useLengthUnit();
  const textures = useApp((s) => selectDocState(s).textures);
  const number = (title: string, key: string, value: number, more: { length?: boolean; step?: number; min?: number; max?: number; integer?: boolean } = {}) => (
    <ScrubField wide label={title} ariaLabel={title} color="var(--dim)" value={value} step={0.01} {...more} {...scrub((v) => ({ [key]: v }))} />
  );
  const choice = <T extends string>(title: string, key: string, value: T, options: readonly T[], names: Readonly<Record<T, string>>) => (
    <Row title={title}>
      <Segmented label={title} value={value} options={options.map((o) => ({ value: o, title: names[o] }))} onChange={(v) => update({ [key]: v })} />
    </Row>
  );
  const axisNames: Record<AxisName, string> = { x: 'X', y: 'Y', z: 'Z' };

  switch (modifier.type) {
    case 'bevel':
      return (
        <>
          {number(t.width, 'width', modifier.width, { length: true, step: 0.001, min: 0 })}
          {number(t.segments, 'segments', modifier.segments, { step: 0.05, min: 1, max: 32, integer: true })}
          {number(t.angle, 'angle', modifier.angle, { step: 1, min: 0, max: 180 })}
        </>
      );
    case 'solidify':
      return (
        <>
          {number(t.thickness, 'thickness', modifier.thickness, { length: true, step: 0.001, min: 0 })}
          {choice(t.side, 'side', modifier.side, solidifySides, t.sides)}
          <Toggle title={t.rim} checked={modifier.rim} onChange={(rim) => update({ rim })} />
        </>
      );
    case 'deform': {
      const sideways = (['x', 'y', 'z'] as const).filter((a) => a !== modifier.axis);
      return (
        <>
          {choice(t.deformation, 'deformation', modifier.deformation, deformations, t.deformations)}
          {choice(t.axis, 'axis', modifier.axis, ['x', 'y', 'z'], axisNames)}
          {modifier.deformation === 'bend' && choice(t.toward, 'toward', modifier.toward !== null && modifier.toward !== modifier.axis ? modifier.toward : sideways[0], sideways, axisNames)}
          {modifier.deformation === 'taper' ? number(t.factor, 'factor', modifier.factor) : number(t.angle, 'angle', modifier.angle, { step: 1 })}
          <div className="grid grid-cols-2 gap-1">
            <ScrubField label={t.rangeStart} ariaLabel={t.rangeStart} value={modifier.range[0]} step={0.01} min={0} max={modifier.range[1]} {...scrub((v) => ({ range: [v, modifier.range[1]] }))} />
            <ScrubField label={t.rangeEnd} ariaLabel={t.rangeEnd} value={modifier.range[1]} step={0.01} min={modifier.range[0]} max={1} {...scrub((v) => ({ range: [modifier.range[0], v] }))} />
          </div>
          {choice(t.fixed, 'fixed', modifier.fixed, deformEnds, t.ends)}
        </>
      );
    }
    case 'shrinkwrap':
      return (
        <>
          <TargetRow objectId={objectId} value={modifier.targetId} update={update} />
          {number(t.distance, 'distance', modifier.distance, { length: true, step: 0.001 })}
          <Row title={t.projection}>
            <PickMenu label={t.projection} value={modifier.projection} placeholder="" options={projections.map((p) => ({ value: p, title: t.projections[p] }))} onChange={(projection) => update({ projection })} />
          </Row>
          {modifier.projection === 'direction' && (
            <>
              <Vector title={t.direction} value={modifier.direction} step={0.01} onChange={(direction) => ({ direction })} scrub={scrub} />
              <Toggle title={t.keepDepth} checked={modifier.keepDepth} onChange={(keepDepth) => update({ keepDepth })} />
            </>
          )}
          <SelectionRow objectId={objectId} value={modifier.selection} update={update} />
        </>
      );
    case 'lattice':
      return (
        <>
          <Vector title={t.divisions} value={modifier.divisions as unknown as Vec3} step={0.05} min={2} max={16} integer onChange={(divisions) => ({ divisions })} scrub={scrub} />
          {choice(t.interpolation, 'interpolation', modifier.interpolation, latticeInterpolations, t.interpolations)}
          <LatticeHandles modifier={modifier} update={update} scrub={scrub} />
        </>
      );
    case 'displace':
      return (
        <>
          {choice(t.pattern, 'pattern', modifier.pattern, displacePatterns, t.patterns)}
          {number(t.strength, 'strength', modifier.strength, { length: true })}
          {number(t.midlevel, 'midlevel', modifier.midlevel)}
          {choice(t.along, 'along', modifier.along, displaceDirections, { normal: t.normal, ...axisNames })}
          {modifier.pattern === 'noise' ? (
            <>
              <Vector title={t.noiseSize} unit={unit} value={modifier.noiseSize} length step={0.01} onChange={(noiseSize) => ({ noiseSize })} scrub={scrub} />
              {number(t.octaves, 'octaves', modifier.octaves, { step: 0.05, min: 1, max: 8, integer: true })}
              {number(t.seed, 'seed', modifier.seed, { step: 0.1, integer: true })}
            </>
          ) : (
            <Row title={t.texture}>
              <PickMenu label={t.texture} value={modifier.textureId} placeholder={Object.keys(textures).length > 0 ? t.pickTexture : t.noTexture} options={Object.values(textures).map((x) => ({ value: x.id, title: x.name }))} onChange={(textureId) => update({ textureId })} />
            </Row>
          )}
          <SelectionRow objectId={objectId} value={modifier.selection} update={update} />
        </>
      );
    case 'curve':
      return (
        <>
          <CurvePoints points={modifier.points} update={update} scrub={scrub} />
          {modifier.spacing === null ? number(all.count, 'count', modifier.count, { step: 0.1, min: 1, max: 1000, integer: true }) : number(t.spacing, 'spacing', modifier.spacing, { length: true, min: 0.001 })}
          <Toggle title={t.fixedSpacing} checked={modifier.spacing !== null} onChange={(on) => update({ spacing: on ? 1 : null })} />
          <Toggle title={t.closed} checked={modifier.closed} onChange={(closed) => update({ closed })} />
          <Toggle title={t.rounded} checked={modifier.rounded} onChange={(rounded) => update({ rounded })} />
          <Toggle title={t.align} checked={modifier.align} onChange={(align) => update({ align })} />
          {modifier.align && choice(t.forward, 'forward', modifier.forward, forwardAxes, { x: 'X', '-x': '−X', z: 'Z', '-z': '−Z' })}
        </>
      );
    case 'weld':
      return number(all.mergeDistance, 'mergeDistance', modifier.mergeDistance, { length: true, step: 0.001, min: 0 });
    case 'weighted_normals':
      return number(t.angle, 'angle', modifier.angle, { step: 1, min: 0, max: 180 });
  }
}
