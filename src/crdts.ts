// crdts.ts
import { existsSync, readFileSync } from "fs";
import { randomBytes } from "crypto";

export { AWORMap, Pair, PNCounter, readData, fromDataLike };
export type { DataLike, ListLike, Data };

interface CRDT<T> {
    toJSON(): {};
    merge(_: T): void;
}

type Dot = [string, number];

interface AWORSetLike<T> {
    id: string,
    set: Iterable<[T, Dot]>,
    ctx: Iterable<Dot>,
}

class AWORSet<T> {
    readonly id: string;
    set: Set<[T, Dot]>;
    ctx: Set<Dot>;

    constructor(id: string, data?: AWORSetLike<T>) {
        this.id = id;
        this.set = new Set(data?.set);
        this.ctx = new Set(data?.ctx);
    }

    toJSON() {
        return {
            id: this.id,
            set: Array.from(this.set),
            ctx: Array.from(this.ctx),
        };
    }

    add(element: T) {
        let next = 0;
        for (const [id, n] of this.ctx) {
            if (this.id === id && n > next) {
                next = n;
            }
        }

        const dot: Dot = [this.id, next + 1];
        this.ctx.add(dot);
        this.set.add([element, dot]);
    }

    delete(element: T) {
        for (const edot of this.set) {
            if (element === edot[0]) {
                this.set.delete(edot);
            }
        }
    }

    merge(other: AWORSet<T>) {
        const set = new Set<[T, Dot]>();
        for (const edot of this.set) {
            if (other.set.has(edot)) {
                set.add(edot);
            }
        }

        for (const edot of this.set) {
            const dot = edot[1];
            if (!other.ctx.has(dot)) {
                set.add(edot);
            }
        }

        for (const edot of other.set) {
            const dot = edot[1];
            if (!this.ctx.has(dot)) {
                set.add(edot);
            }
        }

        this.set = set;

        for (const d of other.ctx) {
            this.ctx.add(d);
        }
    }

    elements() {
        const set = new Set<T>();
        for (const [k, _] of this.set) {
            set.add(k);
        }

        return this.set.values();
    }

    [Symbol.iterator]() {
        return this.elements();
    }
}

interface AWORMapLike<K, V> {
    id: string,
    map: Iterable<[K, V]>,
    keys: AWORSetLike<K>,
}

class AWORMap<K, V extends CRDT<V>> {
    readonly id: string;
    map: Map<K, V>;
    keys: AWORSet<K>;

    constructor(id: string, data?: AWORMapLike<K, V>) {
        this.id = id;
        this.map = new Map(data?.map);
        this.keys = new AWORSet(id, data?.keys);
    }

    toJSON() {
        return {
            id: this.id,
            map: Array.from(this.map),
            keys: this.keys,
        };
    }

    has(key: K) {
        return this.map.has(key);
    }

    get(key: K) {
        return this.map.get(key);
    }

    set(key: K, value: V) {
        this.keys.add(key);
        this.map.set(key, value);
    }

    delete(key: K) {
        this.keys.delete(key);
        this.map.delete(key);
    }

    merge(other: AWORMap<K, V>) {
        this.keys.merge(other.keys);

        for (const [k, _] of this.keys) {
            const a = this.map.get(k);
            const b = other.map.get(k);

            if (a === undefined) {
                this.map.set(k, b!);
            } else if (b === undefined) {
                this.map.set(k, a);
            } else {
                a.merge(b);
                this.map.set(k, a);
            }
        }
    }

    elements() {
        return this.map.entries();
    }

    [Symbol.iterator]() {
        return this.elements();
    }
}

interface GCounterLike {
    id: string,
    ctx: Iterable<Dot>;
}

class GCounter {
    readonly id: string;
    ctx = new Map<string, number>();

    constructor(id: string, data?: GCounterLike) {
        this.id = id;
        this.ctx = new Map(data?.ctx);

        if (data === undefined) {
            this.ctx.set(this.id, 0);
        }
    }

    toJSON() {
        return {
            id: this.id,
            ctx: Array.from(this.ctx),
        };
    }

    get() {
        let total = 0;
        for (const v of this.ctx.values()) {
            total += v;
        }

        return total;
    }

    inc(value = 1) {
        const current = this.ctx.get(this.id)!;
        this.ctx.set(this.id, current + value);
    }

    merge(other: GCounter) {
        for (const [id, value] of this.ctx) {
            const v = Math.max(value, other.ctx.get(id) ?? 0);
            this.ctx.set(id, v);
        }

        for (const [id, value] of other.ctx) {
            this.ctx.set(id, value);
        }
    }
}

interface PNCounterLike {
    id: string,
    incCounter: GCounterLike,
    decCounter: GCounterLike,
}

class PNCounter {
    readonly id: string;
    incCounter: GCounter;
    decCounter: GCounter;

    constructor(id: string, data?: PNCounterLike) {
        this.id = id;
        this.incCounter = new GCounter(id, data?.incCounter);
        this.decCounter = new GCounter(id, data?.decCounter);
    }

    toJSON() {
        return {
            id: this.id,
            incCounter: this.incCounter,
            decCounter: this.decCounter,
        };
    }

    get() {
        return this.incCounter.get() - this.decCounter.get();
    }

    update(value: number) {
        if (value < 0) {
            this.decCounter.inc(-value);
        } else if (value > 0) {
            this.incCounter.inc(value);
        }
    }

    merge(other: PNCounter) {
        this.incCounter.merge(other.incCounter);
        this.decCounter.merge(other.decCounter);
    }
}

interface PairLike<T> {
    fst: T,
    snd: T,
}

class Pair<T extends CRDT<T>> {
    fst: T;
    snd: T;

    constructor(fst: T, snd: T) {
        this.fst = fst;
        this.snd = snd;
    }

    toJSON() {
        return {
            fst: this.fst,
            snd: this.snd,
        }
    }

    merge(other: Pair<T>) {
        this.fst.merge(other.fst);
        this.snd.merge(other.snd);
    }
}

type ListLike = AWORMapLike<string, PairLike<PNCounterLike>>;
interface DataLike {
    id: string,
    lists: [string, ListLike][],
}

type List = AWORMap<string, Pair<PNCounter>>;
interface Data {
    id: string,
    lists: Map<string, List>,
}

function fromDataLike(data: DataLike): Data {
    const map = new Map<string, List>();

    for (const [key, value] of data.lists) {
        const listMap: [string, Pair<PNCounter>][] = [];
        for (const [k, v] of value.map) {
            const fst = new PNCounter(v.fst.id, v.fst);
            const snd = new PNCounter(v.snd.id, v.snd);
            listMap.push([k, new Pair(fst, snd)]);
        }

        const listData = {
            id: value.id,
            map: listMap,
            keys: value.keys,
        };

        const list = new AWORMap<string, Pair<PNCounter>>(value.id, listData);
        map.set(key, list);
    }

    return {
        id: data.id,
        lists: new Map(map),
    };
}

function readData(path: string): Data {
    if (existsSync(path)) {
        const str = readFileSync(path).toString();
        const data: DataLike = JSON.parse(str);
        return fromDataLike(data);
    }

    return {
        id: randomBytes(20).toString("hex"),
        lists: new Map(),
    };
}
