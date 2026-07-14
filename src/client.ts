console.log("Hello, Client!");

import * as zmq from "zeromq";
import { createInterface } from "readline";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { randomBytes, createHash } from "crypto";
import {
    AWORMap,
    Pair,
    PNCounter,
    readData,
    fromDataLike,
} from "./crdts.ts";
import type { DataLike } from "./crdts.ts";

const FRONTEND_ADDR = "tcp://127.0.0.1:5559";

const clientID = process.argv[2];

if (!clientID) {
    console.error("Error: Please provide a client ID (e.g., 'npm run client 1')");
    process.exit(1);
}

console.log("Client Selector:", clientID);

const DATA_FOLDER = `data/client${clientID}`;
const DATA_FILE = `${DATA_FOLDER}/lists.json`;

console.log("Data file path:", DATA_FILE);

if (!existsSync(DATA_FOLDER)) {
    mkdirSync(DATA_FOLDER, { recursive: true });
}

const data = readData(DATA_FILE);
const ID = data.id;
const LISTS = data.lists;

interface State {
    menu: "main" | "list";
    id?: string; // id da lista atualmente aberta
}

const state: State = { menu: "main" };

// socket ZMQ
const sock = new zmq.Request();
sock.connect(FRONTEND_ADDR);
console.log(`Client ${process.pid} connected to ${FRONTEND_ADDR}`);

type ClientMessage =
    | { type: "push"; listName: string; data: DataLike }
    | { type: "pull"; listName: string };

type ServerMessage =
    | { type: "pushResult" }
    | { type: "pullResult"; data: string }
    | { type: "error"; message: string };

const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "> ",
});

function updatePrompt() {
    if (state.menu === "list" && state.id) {
        rl.setPrompt(`${state.id}> `);
    } else {
        rl.setPrompt("> ");
    }
}

function saveLocalData() {
    if (!existsSync(DATA_FOLDER)) {
        mkdirSync(DATA_FOLDER, { recursive: true });
    }

    const dataToSave: DataLike = {
        id: ID,
        lists: Array.from(LISTS),
    };

    writeFileSync(DATA_FILE, JSON.stringify(dataToSave));
}

rl.prompt();

rl.on("line", async (line) => {
    const input = line.trim().split(/\s+/);
    const command = input.at(0);
    const args = input.slice(1);

    switch (state.menu) {
        case "main":
            await handleMainMenu(command, args);
            break;
        case "list":
            await handleListMenu(command, args);
            break;
    }

    updatePrompt();
    rl.prompt();
})
    .on("close", () => {
        saveLocalData();
        sock.close();
        process.exit(0);
    });

// ---------------- MAIN MENU ----------------

async function handleMainMenu(command?: string, args: string[] = []) {
    switch (command) {
        case "help":
            console.log("push     push local changes to the cloud");
            console.log("pull     pull cloud state and merge locally");
            console.log("list     lists all local lists' ids");
            console.log("add      adds a list");
            console.log("delete   deletes a list");
            console.log("edit     opens the list for editing");
            console.log("exit     exits the application");
            break;
        case "push":
            await mainPush(args);
            break;
        case "pull":
            await mainPull(args);
            break;
        case "list":
            mainList(args);
            break;
        case "add":
            mainAdd(args);
            break;
        case "delete":
            mainDelete(args);
            break;
        case "edit":
            mainEdit(args);
            break;
        case "exit":
            exitCmd(args);
            break;
        case undefined:
            break;
        default:
            noop(command!);
            break;
    }
}

async function mainPush(args: string[]) {
    const usage = "Usage: push <list-id>";

    if (args.length !== 1) {
        console.log("The following required arguments were not provided: <list-id>");
        console.log(usage);
        return;
    }

    const listId = args[0];
    const list = LISTS.get(listId);
    if (!list) {
        console.log(`List with id "${listId}" not found`);
        return;
    }

    const hash = generateSha256Hash(args[0]).slice(0, 40);

    console.log(`Generated SHA-256 hash for list name "${args[0]}": ${hash}`);

    const payload: ClientMessage = {
        type: "push",
        listName: hash,
        data: {
            id: ID,
            lists: [[listId, list]],
        } as DataLike,
    };

    console.log(payload);
    console.log(listId);

    await sock.send(Buffer.from(JSON.stringify(payload)));

    const [reply] = await sock.receive();
    const msg = JSON.parse(reply.toString()) as ServerMessage;

    if (msg.type === "error") {
        console.log(`Error from server for list ${listId}:`, msg.message);
        return;
    }

    console.log(`List ${listId} pushed successfully.`);
}

async function mainPull(args: string[]) {
    const usage = "Usage: pull <list name>";

    if (args.length === 0) {
        console.log("The following required arguments were not provided: <list name>");
        console.log(usage);
        return;
    }

    if (args.length > 1) {
        console.log("Unexpected argument found:", args[1]);
        console.log(usage);
        return;
    }

    const hash = generateSha256Hash(args[0]).slice(0, 40);

    console.log(`Generated SHA-256 hash for list name "${args[0]}": ${hash}`);

    const payload: ClientMessage = {
        type: "pull",
        listName: hash,
    };

    await sock.send(Buffer.from(JSON.stringify(payload)));

    const [reply] = await sock.receive();
    const msg = JSON.parse(reply.toString()) as ServerMessage;

    if (msg.type === "error") {
        console.log("Error from server:", msg.message);
        return;
    }

    if (msg.type !== "pullResult") {
        console.log("Unexpected response from server");
        return;
    }

    const serverData = fromDataLike(JSON.parse(msg.data));
    console.log(serverData);

    // merge: cloud -> client
    for (const [listId, remoteList] of serverData.lists) {
        const localList = LISTS.get(listId);
        if (!localList) {
            LISTS.set(listId, remoteList);
        } else {
            localList.merge(remoteList);
            LISTS.set(listId, localList);
        }
    }

    saveLocalData();
    console.log("Pull completed successfully.");
}

function mainList(args: string[]) {
    const usage = "Usage: list";

    if (args.length !== 0) {
        console.log("Unexpected argument found:", args[0]);
        console.log(usage);
        return;
    }

    for (const [k, _] of LISTS) {
        console.log(k);
    }
}

function mainAdd(args: string[]) {
    const usage = "Usage: add <id?>";

    if (args.length > 1) {
        console.log("Unexpected argument found:", args[1]);
        console.log(usage);
        return;
    }

    let id = args.at(0);
    if (id === undefined) {
        id = randomBytes(20).toString("hex");
    }

    if (LISTS.has(id)) {
        console.log("ID already in use:", args[0]);
        console.log(usage);
        return;
    }

    LISTS.set(id, new AWORMap(ID));
}

function mainDelete(args: string[]) {
    const usage = "Usage: delete <id>";

    if (args.length < 1) {
        console.log("The following required arguments were not provided: <id>");
        console.log(usage);
        return;
    } else if (args.length > 1) {
        console.log("Unexpected argument found:", args[1]);
        console.log(usage);
        return;
    }

    const id = args[0];
    if (!LISTS.has(id)) {
        console.log("ID not in use:", args[0]);
        console.log(usage);
        return;
    }

    LISTS.delete(id);
}

function mainEdit(args: string[]) {
    const usage = "Usage: edit <id>";

    if (args.length < 1) {
        console.log("The following required arguments were not provided: <id>");
        console.log(usage);
        return;
    } else if (args.length > 1) {
        console.log("Unexpected argument found:", args[1]);
        console.log(usage);
        return;
    }

    const id = args[0];
    if (!LISTS.has(id)) {
        console.log("ID not in use:", args[0]);
        console.log(usage);
        return;
    }

    state.menu = "list";
    state.id = id;
    console.log(`Entering list: ${id}`);
}

// ---------------- LIST MENU ----------------

async function handleListMenu(command?: string, args: string[] = []) {
    switch (command) {
        case "help":
            console.log("back     goes back to the main menu");
            console.log("list     lists the current list's items");
            console.log("add      adds an item to the current list");
            console.log("delete   deletes an item from the current list");
            console.log("edit     update the item's counters");
            console.log("exit     exits the application");
            break;
        case "back":
            listBack(args);
            break;
        case "list":
            listList(args);
            break;
        case "add":
            listAdd(args);
            break;
        case "delete":
            listDelete(args);
            break;
        case "edit":
            listEdit(args);
            break;
        case "exit":
            exitCmd(args);
            break;
        case undefined:
            break;
        default:
            noop(command!);
            break;
    }
}

function listBack(args: string[]) {
    const usage = "Usage: back";

    if (args.length !== 0) {
        console.log("Unexpected argument found:", args[0]);
        console.log(usage);
        return;
    }

    state.menu = "main";
    state.id = undefined;
    console.log("Returned to main menu");
}

function listList(args: string[]) {
    const usage = "Usage: list";

    if (args.length !== 0) {
        console.log("Unexpected argument found:", args[0]);
        console.log(usage);
        return;
    }

    const list = LISTS.get(state.id!)!;
    for (const [k, v] of list) {
        console.log(k, "\t=>", v.fst.get(), "\t/", v.snd.get());
    }
}

function listAdd(args: string[]) {
    const usage = "Usage: add <name> <quantity>";

    if (args.length < 1) {
        console.log(
            "The following required arguments were not provided: <name> <quantity>"
        );
        console.log(usage);
        return;
    } else if (args.length < 2) {
        console.log("The following required arguments were not provided: <quantity>");
        console.log(usage);
        return;
    } else if (args.length > 2) {
        console.log("Unexpected argument found:", args[2]);
        console.log(usage);
        return;
    }

    const quantity = Number.parseInt(args[1]);
    if (Number.isNaN(quantity)) {
        console.log("The following argument must be an integer:", args[1]);
        console.log(usage);
        return;
    }

    const name = args[0];
    const list = LISTS.get(state.id!)!;
    if (list.has(name)) {
        console.log("Name already in use:", args[0]);
        console.log(usage);
        return;
    }

    const fst = new PNCounter(ID);
    const snd = new PNCounter(ID);
    snd.update(quantity);
    const pair = new Pair(fst, snd);
    list.set(name, pair);
}

function listDelete(args: string[]) {
    const usage = "Usage: delete <name>";

    if (args.length < 1) {
        console.log("The following required arguments were not provided: <name>");
        console.log(usage);
        return;
    } else if (args.length > 1) {
        console.log("Unexpected argument found:", args[1]);
        console.log(usage);
        return;
    }

    const name = args[0];
    const list = LISTS.get(state.id!)!;
    if (!list.has(name)) {
        console.log("Name not in use:", args[0]);
        console.log(usage);
        return;
    }

    list.delete(name);
}

function listEdit(args: string[]) {
    const usage = "Usage: edit <name> <aquired> <needed?>";

    if (args.length < 1) {
        console.log(
            "The following required arguments were not provided: <name> <aquired>"
        );
        console.log(usage);
        return;
    } else if (args.length < 2) {
        console.log("The following required arguments were not provided: <aquired>");
        console.log(usage);
        return;
    } else if (args.length > 3) {
        console.log("Unexpected argument found:", args[3]);
        console.log(usage);
        return;
    }

    const acquired = Number.parseInt(args[1]);
    if (Number.isNaN(acquired)) {
        console.log("The following argument must be an integer:", args[1]);
        console.log(usage);
        return;
    }

    let needed: number | undefined = undefined;
    if (args[2] !== undefined) {
        needed = Number.parseInt(args[2]);
        if (Number.isNaN(needed)) {
            console.log("The following argument must be an integer:", args[2]);
            console.log(usage);
            return;
        }
    }

    const name = args[0];
    const list = LISTS.get(state.id!)!;
    let pair = list.get(name);
    if (pair === undefined) {
        console.log("Name not in use:", args[0]);
        console.log(usage);
        return;
    }

    const fst = new PNCounter(pair.fst.id, pair.fst);
    fst.update(acquired);

    const snd = new PNCounter(pair.snd.id, pair.snd);
    if (needed !== undefined) {
        snd.update(needed);
    }

    pair = new Pair(fst, snd);
    list.set(name, pair);
}

// ---------------- UTILS ----------------

function exitCmd(args: string[]) {
    const usage = "Usage: exit";

    if (args.length !== 0) {
        console.log("Unexpected argument found:", args[0]);
        console.log(usage);
        return;
    }

    rl.close();
}

function noop(command: string) {
    console.log("No such command:", command);
}

function generateSha256Hash(data: string): string {
    const hash = createHash('sha256'); 
    hash.update(data);
    return hash.digest('hex');
}