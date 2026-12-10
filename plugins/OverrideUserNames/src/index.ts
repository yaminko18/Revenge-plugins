import { findByStoreName } from "@vendetta/metro";
import { FluxDispatcher } from "@vendetta/metro/common";
import { after } from "@vendetta/patcher";
import { storage } from "@vendetta/plugin";

// tag added to all print statements to help with debugging with logcat on adb
const TAG = "[custom-names]";

let patches: (() => void)[] = [];

export { default as settings } from "./settings";

function migrateStorage() {
    if (!Array.isArray(storage.overrides)) {
        storage.overrides = [];
    }
}

// Reads the override list live from storage, so entries added or edited in
// settings take effect immediately without a reload.
// An entry with an empty guildId applies on every server; otherwise only on
// the server with that ID.
function getOverrideName(guildId: string | undefined, userId: string | undefined): string | undefined {
    if (!userId) return undefined;
    const entries = storage.overrides || [];
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry || entry.enabled === false) continue;
        if (entry.userId !== userId || !entry.name) continue;
        if (entry.guildId && entry.guildId !== guildId) continue;
        return entry.name;
    }
    return undefined;
}

function refreshUi() {
    try {
        const UserStore = findByStoreName("UserStore");
        if (!UserStore) return;
        const entries = storage.overrides || [];
        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            if (!entry || !entry.userId || entry.enabled === false) continue;
            const user = UserStore.getUser(entry.userId);
            if (user) FluxDispatcher.dispatch({ type: "USER_UPDATE", user });
        }
        console.log(`${TAG} ui refreshed`);
    } catch (e: any) {
        console.log(`${TAG} could not trigger refresh:`, e?.message);
    }
}

export function onLoad() {
    console.log(`${TAG} loaded`);

    migrateStorage();

    const GuildMemberStore = findByStoreName("GuildMemberStore");
    if (!GuildMemberStore) {
        console.log(`${TAG} GuildMemberStore not found`);
        return;
    }

    // Server nickname lookup: getNick(guildId, userId) -> string | null.
    // Using Vendetta's "after" patcher so other plugins' patches stay intact.
    if (GuildMemberStore.getNick) {
        patches.push(after("getNick", GuildMemberStore, (args: any[], res: any) => {
            const override = getOverrideName(args[0], args[1]);
            return override ?? res;
        }));
    }

    // Member object lookup: getMember(guildId, userId). Return a copy with
    // the nick replaced (the original may be frozen/shared, so never mutate).
    if (GuildMemberStore.getMember) {
        patches.push(after("getMember", GuildMemberStore, (args: any[], res: any) => {
            if (!res) return res;
            const override = getOverrideName(args[0], args[1]);
            return override ? { ...res, nick: override } : res;
        }));
    }

    console.log(`${TAG} patches applied for ${(storage.overrides || []).length} entr(y/ies)`);

    // Redraw already-rendered names (startup race).
    refreshUi();
}

export function onUnload() {
    console.log(`${TAG} unloading...`);

    patches.forEach((unpatch) => unpatch());
    patches = [];

    console.log(`${TAG} unloaded`);
}
