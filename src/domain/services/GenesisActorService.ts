import {
  AdaptivePartsCharacterSchema, DEFAULT_CHARACTER_PART_STATIC_ADJUSTMENT,
  LayeredCharacterActionSchema, MouthPoseSetSchema,
  type AdaptivePartsCharacter, type Character, type CharacterPart,
} from '../models/character';
import type { ImageAsset } from '../models/asset';
import { ProjectSchema, type Project } from '../models/project';
import { frameTimeMs } from '../timeline/frame-grid';
import { CharacterService } from './CharacterService';
import { CharacterBoneService } from './CharacterBoneService';

export const GENESIS_ACTOR_TEMPLATES = ['rig', 'image'] as const;
export const GENESIS_ACTOR_COLORS = ['jade', 'coral', 'iris'] as const;
export const GENESIS_ACTOR_SWATCHES = { jade: '#3c9a90', coral: '#da735d', iris: '#7775ca' } as const;
export interface GenesisActorInput {
  name: string;
  template: typeof GENESIS_ACTOR_TEMPLATES[number];
  color: typeof GENESIS_ACTOR_COLORS[number];
  placeholder: boolean;
}

type Part = {
  key: string; name: string; parent: string | null; image: string;
  x: number; y: number; width: number; height: number; jointX: number; jointY: number;
};

// Local coordinates are in pixels. Left/right always mean the actor's left/right.
const part = (
  key: string, name: string, parent: string | null, image: string,
  x: number, y: number, width: number, height: number, jointX = x + width / 2, jointY = y + 5,
): Part => ({ key, name, parent, image, x, y, width, height, jointX, jointY });

export const GENESIS_ACTOR_PARTS: readonly Part[] = [
  part('right-upper-arm', '右上臂', 'torso', 'sleeve', -53, -65, 24, 36),
  part('right-forearm', '右前臂', 'right-upper-arm', 'forearm', -53, -35, 24, 35),
  part('right-hand', '右手', 'right-forearm', 'hand', -53, -6, 24, 22),
  part('left-upper-arm', '左上臂', 'torso', 'sleeve', 29, -65, 24, 36),
  part('left-forearm', '左前臂', 'left-upper-arm', 'forearm', 29, -35, 24, 35),
  part('left-hand', '左手', 'left-forearm', 'hand', 29, -6, 24, 22),
  part('right-thigh', '右大腿', 'pelvis', 'thigh', -28, 4, 26, 43),
  part('right-shin', '右小腿', 'right-thigh', 'shin', -28, 39, 26, 42),
  part('right-foot', '右脚', 'right-shin', 'foot', -32, 73, 34, 21, -15, 76),
  part('left-thigh', '左大腿', 'pelvis', 'thigh', 2, 4, 26, 43),
  part('left-shin', '左小腿', 'left-thigh', 'shin', 2, 39, 26, 42),
  part('left-foot', '左脚', 'left-shin', 'foot', -2, 73, 34, 21, 15, 76),
  part('neck', '颈部', 'torso', 'neck', -13, -86, 26, 30),
  part('pelvis', '骨盆', null, 'pelvis', -31, -14, 62, 35, 0, 0),
  part('torso', '躯干', 'pelvis', 'torso', -36, -71, 72, 69, 0, -8),
  part('head', '头部', 'neck', 'neutral', -42, -155, 84, 84, 0, -77),
];

export function genesisActorImageKeys(template: GenesisActorInput['template']): readonly string[] {
  return template === 'image'
    ? ['neutral', 'happy', 'open']
    : [...new Set([...GENESIS_ACTOR_PARTS.map((entry) => entry.image), 'happy', 'open'])];
}

/** Accepts only already materialized project assets. No renderer or file-system
 * dependencies: confirmed script candidates can consume the same rules. */
export function createGenesisActor(
  project: Project,
  input: GenesisActorInput,
  images: ReadonlyMap<string, ImageAsset>,
  createId: () => string = () => crypto.randomUUID(),
  characterId?: string,
): { project: Project; character: Character } {
  const assetId = (key: string): string => {
    const image = images.get(key);
    if (!image || !project.assets.some((asset) => asset.kind === 'image' && asset.id === image.id)) {
      throw new Error('替身的内置图片不完整。');
    }
    return image.id;
  };
  const name = input.name.trim();
  if (!name) throw new Error('请输入角色名称。');
  const service = new CharacterService({ createId, ...(characterId ? { createCharacterId: () => characterId } : {}) });
  let next: Project;
  if (input.template === 'image') {
    next = service.create(project, {
      name,
      expressions: [{ name: '默认', assetId: assetId('neutral') }, { name: '高兴', assetId: assetId('happy') }],
      mouthOpenAssetId: assetId('open'),
    });
  } else {
    const partIds = new Map(GENESIS_ACTOR_PARTS.map(({ key }) => [key, createId()]));
    const idOf = (key: string) => partIds.get(key)!;
    const parts = GENESIS_ACTOR_PARTS.map((p, drawOrder): CharacterPart => {
      const transform = { a: 1, b: 0, c: 0, d: 1, tx: p.x, ty: p.y };
      const asset = images.get(p.image);
      if (asset?.width !== p.width || asset.height !== p.height) throw new Error('替身的内置图片尺寸不匹配。');
      return {
        partId: idOf(p.key), assetId: assetId(p.image),
        source: { kind: 'manual', sourceId: `genesis:v1:${p.key}` },
        restTransform: transform, sourceRestTransform: transform,
        staticAdjustment: { ...DEFAULT_CHARACTER_PART_STATIC_ADJUSTMENT },
        imageMapping: { sourceWidth: p.width, sourceHeight: p.height,
          crop: { x: 0, y: 0, width: p.width, height: p.height }, exportScale: 1 },
        visible: true, drawOrder, displayName: p.name,
      };
    });
    next = service.createAdaptiveParts(project, { name, parts });
    const characterId = next.characters.at(-1)!.id;
    next = service.setAdaptivePartsFaceBinding(next, characterId, { targetPartId: idOf('head') });
    next = service.addExpression(next, characterId, { name: '默认', assetId: assetId('neutral') });
    const withFace = next.characters.at(-1)! as AdaptivePartsCharacter;
    next = service.setDefaultExpression(next, characterId, withFace.expressions![0]!.id);
    next = service.addExpression(next, characterId, { name: '高兴', assetId: assetId('happy') });
    next = service.setMouthOpenAsset(next, characterId, assetId('open'));

    const boneService = new CharacterBoneService({ createId });
    const built = new Map<string, string>();
    const pending = new Map(GENESIS_ACTOR_PARTS.map(p => [p.key, p]));
    while (pending.size) {
      const p = [...pending.values()].find(p => p.parent === null || built.has(p.parent));
      if (!p) throw new Error('内置骨架的父级不完整。');
      const parent = GENESIS_ACTOR_PARTS.find(entry => entry.key === p.parent);
      next = boneService.createBone(next, characterId, {
        name: p.name, parentBoneId: p.parent ? built.get(p.parent)! : null,
        // Face is protected by the existing facial compositor; its head bone
        // remains a semantic joint without a second driver on the same image.
        ...(p.key === 'head' ? {} : { partId: idOf(p.key) }),
        restLocal: { x: p.jointX - (parent?.jointX ?? 0), y: p.jointY - (parent?.jointY ?? 0), rotationDeg: 0 },
        length: Math.max(8, p.height - 6),
      });
      built.set(p.key, (next.characters.at(-1)! as AdaptivePartsCharacter).bones!.at(-1)!.id);
      pending.delete(p.key);
    }
    const adaptive = next.characters.at(-1)! as AdaptivePartsCharacter;
    const wave = createGenesisWave(idOf, createId);
    const idle = LayeredCharacterActionSchema.parse({
      id: createId(), name: '待机', kind: 'layered', headAnchorPartId: idOf('neck'),
      tracks: ['neck', 'torso', 'left-upper-arm', 'left-forearm', 'left-hand',
        'right-upper-arm', 'right-forearm', 'right-hand'].map(key => ({
        partId: idOf(key), property: 'transform.offsetY',
        keys: [0, 12, 24].map((frame, i) => ({
          timeMs: frameTimeMs(frame), value: i === 1 ? -2 : 0, interpolationToNext: 'ease-in-out',
        })),
      })),
    });
    const standing = { id: createId(), name: '站立', parts: [],
      bones: [...built.values()].map(boneId => ({ boneId, pose: { rotationDeg: 0, offsetX: 0, offsetY: 0, scaleX: 1, scaleY: 1 } })) };
    const character = AdaptivePartsCharacterSchema.parse({ ...adaptive, actions: [wave, idle], bodyPoses: [standing] });
    next = { ...next, characters: next.characters.map(c => c.id === characterId ? character : c) };
  }
  const base = next.characters.at(-1)!;
  const rest = createId(), open = createId();
  const mouthPoseSet = MouthPoseSetSchema.parse({
    restPoseId: rest, driveMode: 'asset-loop',
    poses: [
      { id: rest, name: '闭嘴', source: { kind: 'image', assetId: assetId('neutral') }, target: { kind: 'face' } },
      { id: open, name: '张嘴', source: { kind: 'image', assetId: assetId('open') }, target: { kind: 'face' } },
    ],
    analyzerMapping: { rest, closed: rest, open, wide: open, round: open },
  });
  next = ProjectSchema.parse({
    ...next,
    characters: next.characters.map(c => c.id === base.id ? {
      ...c, mouthPoseSet, ...(input.placeholder ? { appearanceStatus: 'placeholder' } : {}),
    } : c),
  });
  return { project: next, character: next.characters.find(c => c.id === base.id)! };
}

function createGenesisWave(idOf: (key: string) => string, createId: () => string) {
  const arm = ['left-upper-arm', 'left-forearm', 'left-hand'].map(key => GENESIS_ACTOR_PARTS.find(p => p.key === key)!);
  const phases = [0, 6, 10, 14, 18, 24];
  const frames = Array.from({ length: 25 }, (_, frame) => frame);
  const angles = [[0, 0], [-145, -190], [-145, -152], [-145, -190], [-145, -152], [0, 0]];
  // Sample the resulting connected arm at each frame. Interpolating hand
  // offsets only between the large phase angles would move the hand on a
  // straight chord while the wrist moves on an arc.
  const poses = frames.map(frame => {
    const end = phases.findIndex(value => value >= frame);
    const start = Math.max(end - 1, 0);
    const t = end === start ? 0 : (frame - phases[start]!) / (phases[end]! - phases[start]!);
    const [upper, lower] = angles[start]!.map((angle, joint) => angle + (angles[end]![joint]! - angle) * t);
    let jointX = arm[0]!.jointX, jointY = arm[0]!.jointY;
    return arm.map((p, index) => {
      const angle = index === 0 ? upper! : lower!;
      const radians = angle * Math.PI / 180;
      const cos = Math.cos(radians), sin = Math.sin(radians);
      const dx = p.jointX - p.x - p.width / 2, dy = p.jointY - p.y - p.height / 2;
      const pose = [jointX - p.x - p.width / 2 - dx * cos + dy * sin,
        jointY - p.y - p.height / 2 - dx * sin - dy * cos, angle];
      const child = arm[index + 1];
      if (child) {
        const x = child.jointX - p.jointX, y = child.jointY - p.jointY;
        jointX += x * cos - y * sin;
        jointY += x * sin + y * cos;
      }
      return pose;
    });
  });
  return LayeredCharacterActionSchema.parse({
    id: createId(), name: '挥手', kind: 'layered',
    tracks: arm.flatMap((p, index) => ['transform.offsetX', 'transform.offsetY', 'transform.rotationDeg'].map((property, channel) => ({
      partId: idOf(p.key), property,
      keys: frames.map((frame, key) => ({ timeMs: frameTimeMs(frame),
        value: poses[key]![index]![channel], interpolationToNext: 'linear' })),
    }))),
  });
}

export function promoteGenesisActor(project: Project, characterId: string): Project {
  const current = project.characters.find(character => character.id === characterId);
  if (current?.appearanceStatus !== 'placeholder') return project;
  const promoted = { ...current };
  delete promoted.appearanceStatus;
  return ProjectSchema.parse({ ...project,
    characters: project.characters.map(character => character === current ? promoted : character) });
}
