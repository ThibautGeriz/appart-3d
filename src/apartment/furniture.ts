import * as THREE from "three";
import { CATALOG } from "../data/catalog";
import type { ApartmentDef } from "../data/apartment";
import type { Collider } from "../player/movement";
import {
  blocksPlayer,
  decorLayout,
  defaultSelection,
  fits,
  furnishingLayout,
  slot as slotOf,
  type FurnishingDef,
  type Placement,
  type Selection,
  type SlotDef,
  type SlotId,
  wallBedOpenRect,
} from "./furnishing";
import { roomAt } from "./furnishing";
import { loadFile, prepare } from "./models";
import { rectCollider } from "./plan";
import { poseWallBed, stepOpening } from "./wallBed";
import { groupBy, instanced, placementMatrix } from "./instancing";
import type { RoomCuller } from "./rooms";

/** A model to place: a product or a piece of decor. */
interface Piece {
  file: string;
  x: number;
  z: number;
  /** elevation of the origin (decor on or in furniture) */
  y?: number;
  rotationY: number;
  wallBed: boolean;
  /** a sofa whose backs slide: how far */
  backTravel?: number;
}

/** Marks the wall bed's model, so a click on any of its meshes finds it. */
const WALL_BED_TAG = "wallBed";

/** Is this object (or one of its parents) the wall bed? */
export function isWallBed(object: THREE.Object3D | null): boolean {
  for (let o = object; o; o = o.parent) if (o.userData[WALL_BED_TAG]) return true;
  return false;
}

/** Marks a sofa whose backs slide ("dossiers avance-recule"). */
const SLIDING_SOFA_TAG = "slidingSofa";

/** Is this object (or one of its parents) a sofa whose backs slide? */
export function isSlidingSofa(object: THREE.Object3D | null): boolean {
  for (let o = object; o; o = o.parent) if (o.userData[SLIDING_SOFA_TAG]) return true;
  return false;
}

/** Seconds for the backs to slide all the way. */
const BACK_SLIDE_TIME = 0.6;

/** Smooth 0 → 1 ease (in and out). Pure. */
export function ease(t: number): number {
  const c = Math.min(1, Math.max(0, t));
  return c * c * (3 - 2 * c);
}

/**
 * The sliding back cushions of a sofa model: nodes named sofa-back-z / -x
 * (GLTFLoader may add a suffix), with their rest position.
 */
function slidingBacks(
  model: THREE.Object3D,
): { node: THREE.Object3D; axis: "x" | "z"; rest: number }[] {
  const out: { node: THREE.Object3D; axis: "x" | "z"; rest: number }[] = [];
  model.traverse((o) => {
    const m = /^sofa-back-([xz])/.exec(o.name);
    if (m) {
      const axis = m[1] as "x" | "z";
      out.push({ node: o, axis, rest: o.position[axis] });
    }
  });
  return out;
}

const STORAGE_KEY = "appart-3d.furniture";

/** Fabric colour per upholstery material, "#rrggbb" (the sofa's and the chairs' are separate). */
export type FabricColors = Record<string, string>;

/** Each fabric's first colour (the Roma: mustard, as in the showroom). Pure. */
export function defaultColors(): FabricColors {
  const colors: FabricColors = {};
  for (const p of CATALOG) if (p.fabric) colors[p.fabric.material] ??= p.fabric.colors[0].hex;
  return colors;
}

const HEX = /^#[0-9a-f]{6}$/i;

interface Saved {
  selection: Selection;
  colors: FabricColors;
}

/**
 * What to start from: the defaults, what the viewer saved, and the locks.
 * A locked slot (choice made) keeps its default product whatever was saved,
 * and its fabric's first colour — the colour it was bought in. Pure.
 */
export function restore(
  def: FurnishingDef,
  saved: Partial<Record<SlotId, string>> & { colors?: FabricColors; sofaColor?: string },
): Saved {
  const defaults = defaultSelection(def);
  const valid = (s: SlotDef) => {
    if (s.locked) return defaults[s.id];
    const p = CATALOG.find((x) => x.id === saved[s.id]);
    return p && fits(s, p) ? p.id : defaults[s.id];
  };
  const colors = defaultColors();
  // before the chairs had colours, only the sofa's was saved
  const stored = { "roma fabric": saved.sofaColor, ...saved.colors };
  for (const [material, hex] of Object.entries(stored)) {
    if (material in colors && typeof hex === "string" && HEX.test(hex)) colors[material] = hex;
  }
  for (const s of def.slots) {
    if (!s.locked) continue;
    const fabric = CATALOG.find((p) => p.id === defaults[s.id])?.fabric;
    if (fabric) colors[fabric.material] = fabric.colors[0].hex; // the bought colour
  }
  return {
    selection: Object.fromEntries(def.slots.map((s) => [s.id, valid(s)])) as Selection,
    colors,
  };
}

/** Saved choice (per viewer), falling back to the slot's default for anything unknown or too wide. */
function load(def: FurnishingDef): Saved {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Partial<
      Record<SlotId, string>
    > & { colors?: FabricColors; sofaColor?: string };
    return restore(def, saved);
  } catch {
    return restore(def, {});
  }
}

function save(saved: Saved): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...saved.selection, colors: saved.colors }));
  } catch {
    // private mode / blocked storage: the choice just is not remembered
  }
}

export interface Furniture {
  /** add to the apartment group, so click-to-move can aim at it */
  group: THREE.Group;
  selection: Selection;
  placements: Placement[];
  /** put a product in a slot; resolves once the new models are in */
  select(slot: SlotId, id: string): Promise<void>;
  /** upholstery colours, by fabric material ("#rrggbb") */
  colors: FabricColors;
  setColor(material: string, color: string): void;
  /** called after each change (rebuild the path grid, shadows…), with the rooms whose models came in (all: undefined) */
  onChange(listener: (rooms?: Set<string>) => void): void;
  /** the wall bed is open (or opening) */
  bedOpen: boolean;
  /** open the wall bed if closed, close it if open (animated) */
  toggleBed(): void;
  /** the sofa's backs are slid back (deep seat), or sliding there */
  sofaBacksBack: boolean;
  /** slide the sofa's backs back, or forward again (animated) */
  toggleSofaBacks(): void;
  /** advance animations; true while something moves (shadows need a redraw) */
  update(dt: number): boolean;
}

/**
 * The movable furniture: loads the selected catalog GLBs, places them from the
 * layout and keeps their colliders in `colliders` (shared with the player).
 */
export function createFurniture(
  def: ApartmentDef,
  colliders: Collider[],
  isTouch: boolean,
  culler: RoomCuller,
): Furniture {
  const group = new THREE.Group();
  group.name = "furniture";
  /** one group per room: hidden when the room cannot be seen, filled when first seen */
  const roomGroups = new Map<string, THREE.Group>();
  const roomGroup = (room: string) => {
    let g = roomGroups.get(room);
    if (!g) {
      g = new THREE.Group();
      g.name = room;
      roomGroups.set(room, g);
      group.add(g);
      culler.add(g, room);
    }
    return g;
  };
  /** rooms whose models are in, for the current selection */
  const loaded = new Set<string>();
  const listeners: ((rooms?: Set<string>) => void)[] = [];
  let own: Collider[] = [];
  let version = 0;
  let bedModel: THREE.Object3D | null = null;
  let bedPlacement: Placement | null = null;
  /** 0 closed → 1 open */
  let opening = 0;
  let openCollider: Collider | null = null;
  /** the sofa's sliding backs, and how far they are slid (0 → 1) */
  let backs: ReturnType<typeof slidingBacks> = [];
  let backTravel = 0;
  let slid = 0;
  const poseBacks = () => {
    const k = ease(slid) * backTravel;
    for (const b of backs) b.node.position[b.axis] = b.rest - k;
  };

  /** The open bed takes floor: add / remove its collider, then notify. */
  const setOpenCollider = (on: boolean) => {
    if (on === (openCollider !== null)) return;
    if (openCollider) {
      colliders.splice(colliders.indexOf(openCollider), 1);
      openCollider = null;
    } else {
      const rect = bedPlacement && wallBedOpenRect(bedPlacement);
      if (!rect) return;
      openCollider = rectCollider(rect);
      colliders.push(openCollider);
    }
    listeners.forEach((l) => l());
  };

  const saved = load(def.furnishing);
  const persist = () => save({ selection: furniture.selection, colors: furniture.colors });
  /** tint the fabrics (each shared by its model's meshes) */
  const tint = () =>
    group.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      for (const m of [o.material].flat() as THREE.Material[]) {
        const color = furniture.colors[m.name];
        if (color && "color" in m) (m.color as THREE.Color).set(color);
      }
    });

  const furniture: Furniture = {
    group,
    selection: saved.selection,
    colors: saved.colors,
    placements: [],
    async select(slot, id) {
      // a locked slot keeps its product (the toolbar disables the choices;
      // this also covers a saved page with the panel still open)
      if (slotOf(def.furnishing, slot).locked) return;
      furniture.selection = { ...furniture.selection, [slot]: id };
      persist();
      await place();
    },
    setColor(material, color) {
      furniture.colors = { ...furniture.colors, [material]: color };
      persist();
      tint();
    },
    onChange(listener) {
      listeners.push(listener);
    },
    bedOpen: false,
    toggleBed() {
      if (!bedModel) return;
      furniture.bedOpen = !furniture.bedOpen;
      // opening takes the floor right away; closing frees it once folded up
      if (furniture.bedOpen) setOpenCollider(true);
    },
    sofaBacksBack: false,
    toggleSofaBacks() {
      if (backs.length === 0) return;
      furniture.sofaBacksBack = !furniture.sofaBacksBack;
    },
    update(dt) {
      let moving = false;
      const backTarget = furniture.sofaBacksBack ? 1 : 0;
      if (backs.length > 0 && slid !== backTarget) {
        const step = dt / BACK_SLIDE_TIME;
        slid = backTarget > slid ? Math.min(1, slid + step) : Math.max(0, slid - step);
        poseBacks();
        moving = true;
      }
      if (!bedModel) return moving;
      const target = furniture.bedOpen ? 1 : 0;
      if (opening === target) return moving;
      opening = stepOpening(opening, furniture.bedOpen, dt);
      poseWallBed(bedModel, opening);
      if (opening === 0) setOpenCollider(false);
      return true;
    },
  };

  /** what the current selection places: products and their decor (rugs, the plant) */
  let pieces: Piece[] = [];

  /**
   * Load and place the models of these rooms (lazy: a room's furniture
   * arrives the first time it can be seen). Copies of one model in a room
   * are drawn as instances.
   */
  async function loadRooms(rooms: Iterable<string>): Promise<void> {
    const current = version;
    const wanted = [...rooms].filter((r) => !loaded.has(r));
    if (wanted.length === 0) return;
    for (const r of wanted) loaded.add(r);
    const inRooms = pieces.filter((p) => wanted.includes(roomAt(def, p.x, p.z)));
    const batches = groupBy(inRooms, (p) => `${roomAt(def, p.x, p.z)}|${p.file}`);
    const models = await Promise.all(batches.map((b) => loadFile(b[0].file)));
    if (current !== version) return; // the selection changed meanwhile
    batches.forEach((batch, i) => {
      const parent = roomGroup(roomAt(def, batch[0].x, batch[0].z));
      const model = prepare(models[i].clone(), isTouch);
      // rugs: no shadow of their own, but they receive them
      if (batch[0].file.includes("rug")) model.traverse((o) => (o.castShadow = false));
      if (batch.length > 1 && !batch[0].wallBed) {
        const transforms = batch.map((p) => placementMatrix(p.x, p.y ?? 0, p.z, p.rotationY));
        parent.add(instanced(model, transforms));
        return;
      }
      const p = batch[0];
      model.position.set(p.x, p.y ?? 0, p.z);
      model.rotation.y = p.rotationY;
      if (p.wallBed) {
        model.userData[WALL_BED_TAG] = true;
        bedModel = model;
        poseWallBed(model, opening);
      }
      const travel = p.backTravel;
      if (travel) {
        model.userData[SLIDING_SOFA_TAG] = true;
        backs = slidingBacks(model);
        backTravel = travel;
        poseBacks();
      }
      parent.add(model);
    });
    tint();
    listeners.forEach((l) => l(new Set(wanted)));
  }
  culler.onReveal((rooms) => void loadRooms(rooms));

  async function place(): Promise<void> {
    ++version;
    const placements = furnishingLayout(def.furnishing, furniture.selection);
    const decor = decorLayout(def.furnishing, furniture.selection, placements);
    pieces = [
      ...placements.map((p) => ({
        ...p,
        file: p.product.id,
        wallBed: !!p.product.wallBed,
        backTravel: p.product.sofa?.backTravel,
      })),
      ...decor.map((d) => ({ ...d, wallBed: false })),
    ];
    for (const g of roomGroups.values()) g.clear();
    loaded.clear();
    bedModel = null;
    backs = [];
    bedPlacement = placements.find((p) => p.product.wallBed) ?? null;
    furniture.placements = placements;
    // swap our colliders in the shared list (kept by reference by the player);
    // the sofa and the coffee table do not block (blocksPlayer)
    for (const c of own) colliders.splice(colliders.indexOf(c), 1);
    own = [
      ...placements.filter(blocksPlayer).flatMap((p) => (p.rects ?? [p.rect]).map(rectCollider)),
      ...decor.flatMap((d) => (d.rect ? [rectCollider(d.rect)] : [])),
    ];
    colliders.push(...own);
    // an open bed switched for another product: its open footprint follows
    if (openCollider) colliders.splice(colliders.indexOf(openCollider), 1);
    openCollider = null;
    const openRect = furniture.bedOpen && bedPlacement ? wallBedOpenRect(bedPlacement) : null;
    if (openRect) {
      openCollider = rectCollider(openRect);
      colliders.push(openCollider);
    }
    listeners.forEach((l) => l());
    // models: the visible rooms on the next frame, the others when first seen
    culler.rescan();
  }

  void place();
  return furniture;
}
