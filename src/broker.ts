console.log("Hello, Broker!");

import * as zmq from "zeromq";

const FRONTEND_ADDR = "tcp://127.0.0.1:5559"; // Endpoint for Clients
const BACKEND_ADDR = "tcp://127.0.0.1:5560";  // Endpoint for Workers

type Frame = Buffer;

async function run() {
    // 1. Frontend ROUTER: Receives requests from Clients
    const frontend = new zmq.Router();
    await frontend.bind(FRONTEND_ADDR);
    console.log(`Frontend bound at ${FRONTEND_ADDR}`);

    // 2. Backend ROUTER: Manages connections to Workers
    const backend = new zmq.Router();
    await backend.bind(BACKEND_ADDR);
    console.log(`Backend bound at ${BACKEND_ADDR}`);
    
    const totalWorkers: string[] = []; 
    
    const workerHashToSocket: Record<string, Buffer> = {}; 
    
    const availableWorkersSplit: Record<string, number> = {};
    
    // Request Queue: Buffer for requests when workers are busy
    const pendingRequests: Frame[][] = [];

    /**
     * Dispatcher Function
     * Checks pending requests and attempts to route them to specific workers
     * based on the Consistent Hashing ring.
     */
    async function dispatch() {
        // This loop attempts to process the queue.
        // If a target worker is busy, the request is rotated to the back of the queue.
        const initialQueueLength = pendingRequests.length;
        let processedCount = 0;

        // Iterate through pending requests (prevent infinite loop if all workers busy)
        while (pendingRequests.length > 0 && processedCount < initialQueueLength) {
            
            // Peek at the first request to determine destination
            const currentRequest = pendingRequests[0];
            const buf = currentRequest[2] as Buffer; // The payload frame

            // Extract List ID to determine routing key
            const messageListID = JSON.parse(buf.toString()).listName;

            console.log(`Dispatching request for list ID: ${messageListID}`);

            // Sort workers to ensure the ring is ordered
            totalWorkers.sort((a, b) => a.localeCompare(b)); 
            
            // Find the correct worker responsible for this List ID
            const workerHash = findNext(messageListID, totalWorkers); 

            if (availableWorkersSplit[workerHash] === 1) {
                // Worker is AVAILABLE
                availableWorkersSplit[workerHash] = 0; // Mark as busy

                const workerSocketId = workerHashToSocket[workerHash];
                const clientMsg = pendingRequests.shift()!; // Remove from queue
                const [clientId, _empty, ...body] = clientMsg;

                // Forward to Worker: [WorkerID, ClientID, Body...]
                await backend.send([workerSocketId, clientId, ...body]);
            } 
            else {
                // Worker is BUSY
                // Rotate the request to the back of the queue to unblock other requests
                // that might be destined for different, available workers.
                pendingRequests.push(pendingRequests.shift()!);
            }
            
            processedCount++;
        }
    }

    (async () => {
        for await (const frames of backend) {
            // backend receives: [WorkerSocketID, ...Payload]
            const [workerId, ...rest] = frames as Frame[];

            // Case A: Worker Registration (only 1 frame in payload)
            if (rest.length === 1) {
                try {
                    const msg = JSON.parse(rest[0].toString());
                    if (msg.type === "ready" && msg.workerId) {
                        const workerHash = msg.workerId;
                        console.log(`Worker ${workerHash} -> READY`);

                        // Add to ring if new
                        if (!totalWorkers.includes(workerHash)) {
                            totalWorkers.push(workerHash);
                        }
                        
                        // Update routing table (SocketIDs change on reconnect)
                        workerHashToSocket[workerHash] = workerId;
                        availableWorkersSplit[workerHash] = 1;
                    }
                } catch (e) {
                    console.error("Error parsing READY message:", e);
                }

            } else {
                // Case B: Worker Reply (forwarding to client)
                // Format: [ClientId, ...ReplyBody]
                const [clientId, ...replyBody] = rest;

                // Send to Client: [ClientId, EmptyDelimiter, ...ReplyBody]
                await frontend.send([clientId, Buffer.alloc(0), ...replyBody]);

                // Mark the worker as available again
                // We reverse-lookup the hash based on the SocketID
                const workerHash = Object.keys(workerHashToSocket).find(
                    hash => workerHashToSocket[hash].equals(workerId)
                );
                
                if (workerHash !== undefined) {
                    availableWorkersSplit[workerHash] = 1;
                }
            }

            // Trigger dispatch now that a worker might be free or new
            dispatch().catch((err) => console.error("dispatch() failed:", err));
        }
    })().catch((err) => {
        console.error("Error in backend loop:", err);
        process.exit(1);
    });

    (async () => {
        for await (const frames of frontend) {
            // Client sends: [ClientID, Empty, Body] 
            // We push the whole frame set to queue
            const msg = frames as Frame[];
            pendingRequests.push(msg);
            
            // Attempt to process queue
            dispatch().catch((err) => console.error("dispatch() failed:", err));
        }
    })().catch((err) => {
        console.error("Error in frontend loop:", err);
        process.exit(1);
    });
}

run().catch((err) => {
    console.error("Broker failed:", err);
    process.exit(1);
});

/**
 * Consistent Hashing Lookup
 * Finds the first node in the sorted array `arr` that is greater than or equal to `x`.
 * If `x` is larger than all elements, it wraps around to the first element.
 * @param x - The hash of the list ID
 * @param arr - The sorted array of worker hashes
 */
function findNext(x: string, arr: string[]): string {
    for (let i = 0; i < arr.length; i++) {
        if (arr[i] >= x) {
            return arr[i];
        }
    }
    return arr[0];
}