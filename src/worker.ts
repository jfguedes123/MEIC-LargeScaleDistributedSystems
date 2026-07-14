import * as zmq from "zeromq";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { fromDataLike, readData } from "./crdts.ts";
import type { Data, DataLike, ListLike } from "./crdts.ts";
import { createHash } from "crypto";

console.log("Hello, Worker!");

// Parse command line arguments for worker identity
const folderID = process.argv[2];
if (!folderID) {
    console.error("Error: Worker ID argument missing.");
    process.exit(1);
}

console.log(`Worker ID: ${folderID}`);
const WORKER_DIR = `data/worker${folderID}`;
const CLOUD_FILE = `${WORKER_DIR}/cloud.json`;
const BACKEND_ADDR = "tcp://127.0.0.1:5560";

// Ensure the worker's data directory exists
if (!existsSync(WORKER_DIR)) {
    mkdirSync(WORKER_DIR, { recursive: true });
}

type ClientMessage =
    | { type: "push"; listName: string; data: DataLike }
    | { type: "pull"; listName: string };

type ServerMessage =
    | { type: "pushResult" }
    | { type: "pullResult"; data: string }
    | { type: "error"; message: string };

// Load initial state from disk
const CLOUD: Data = readData(CLOUD_FILE);
console.log(`Loaded cloud state with ${CLOUD.lists.size} lists`);

/**
 * Converts the full internal CRDT Data structure into a serializable JSON-compatible object.
 * This is used when saving the entire cloud state to disk.
 *
 * @param data - The internal Data object containing all lists.
 * @returns A DataLike object ready for JSON serialization.
 */
function toDataLike(data: Data): DataLike {
    const lists: [string, ListLike][] = [];
    for (const [key, list] of data.lists) {
        const map: [string, { fst: any; snd: any }][] = [];
        for (const [k, v] of list.map) {
            map.push([k, { fst: v.fst.toJSON(), snd: v.snd.toJSON() }]);
        }
        lists.push([
            key,
            {
                id: list.id,
                map,
                keys: list.keys.toJSON() as any,
            },
        ]);
    }
    return { id: data.id, lists } as DataLike;
}

/**
 * Extracts a specific list from the cloud state and wraps it in a DataLike structure.
 * This is used when a client pulls a specific list, sending only the requested data
 * rather than the entire database.
 *
 * @param listId - The unique identifier of the list to serialize.
 * @param list - The actual CRDT list object.
 * @returns A DataLike object containing only the requested list.
 */
function listToDataLike(listId: string, list: any): DataLike {
    const map: [string, { fst: any; snd: any }][] = [];
    for (const [k, v] of list.map) {
        map.push([k, { fst: v.fst.toJSON(), snd: v.snd.toJSON() }]);
    }
    return {
        id: CLOUD.id,
        lists: [
            [
                listId,
                {
                    id: list.id,
                    map,
                    keys: list.keys.toJSON() as any,
                },
            ],
        ],
    } as DataLike;
}

/**
 * Persists the current in-memory CLOUD state to the filesystem.
 * This ensures data durability after merges.
 */
function saveCloudState() {
    if (!existsSync("data")) {
        mkdirSync("data");
    }
    const dataToSave: DataLike = toDataLike(CLOUD);
    writeFileSync(CLOUD_FILE, JSON.stringify(dataToSave));
}

/**
 * Generates a SHA-256 hash for a given string.
 * Used for comparing list names against hashed identifiers used in the protocol.
 */
function generateSha256Hash(data: string): string {
    const hash = createHash('sha256');
    hash.update(data);
    return hash.digest('hex');
}

/**
 * Main worker execution function.
 * 1. Connects to the ZeroMQ Load Balancer (Backend).
 * 2. Sends a "ready" signal with a deterministic worker ID.
 * 3. Enters a loop to process incoming 'push' and 'pull' requests from clients.
 */
async function run() {
    const sock = new zmq.Dealer();
    sock.connect(BACKEND_ADDR);
    console.log(`Worker ${process.pid} connected to ${BACKEND_ADDR}`);

    // Generate deterministic worker ID from folderID hash for LB routing
    const workerHash = createHash("sha256").update(folderID).digest().slice(0, 15).toString("hex");
    const readyMessage = JSON.stringify({ type: "ready", workerId: workerHash });

    await sock.send(readyMessage);

    for await (const frames of sock) {
        const [clientId, payload] = frames;
        let reply: ServerMessage | undefined;

        try {
            const msg = JSON.parse(payload.toString()) as ClientMessage;

            if (msg.type === "push") {
                console.log(`Received push from client ${clientId.toString("hex").substring(0, 8)}...`);
                
                const incoming = fromDataLike(msg.data);
                
                // Merge client lists into cloud state
                for (const [listId, remoteList] of incoming.lists) {
                    const local = CLOUD.lists.get(listId);
                    if (!local) {
                        CLOUD.lists.set(listId, remoteList);
                    } else {
                        local.merge(remoteList);
                        CLOUD.lists.set(listId, local);
                    }
                }
                
                saveCloudState();
                console.log(`Push merged and saved`);
                reply = { type: "pushResult" };

            } else if (msg.type === "pull") {
                console.log(`Received pull request from client ${clientId.toString("hex").substring(0, 8)}...`);
                
                // Iterate lists to find the one matching the requested hash
                for (const [listId, list] of CLOUD.lists) {
                    const hash = generateSha256Hash(listId).slice(0, 40);

                    if (hash === msg.listName) {
                        const result = CLOUD.lists.get(listId);
                        const dataToSend = listToDataLike(listId, result!);
                        reply = { type: "pullResult", data: JSON.stringify(dataToSend) };
                        break;
                    }
                }

                if (!reply) {
                    reply = { type: "error", message: "List not found" };
                }

            } else {
                reply = { type: "error", message: "Unknown message type" };
            }

        } catch (e) {
            console.error("Error processing request:", e);
            reply = { type: "error", message: "Invalid request format" };
        }

        // Send response back to the specific client
        await sock.send([clientId, Buffer.from(JSON.stringify(reply))]);
    }
}

run().catch((err) => {
    console.error("Worker failed:", err);
    process.exit(1);
});