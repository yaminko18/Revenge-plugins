import { findByStoreName } from "@vendetta/metro";
import { ReactNative } from "@vendetta/metro/common";
import { getAssetIDByName } from "@vendetta/ui/assets";
import { semanticColors } from "@vendetta/ui";
import { storage } from "@vendetta/plugin";
import { useProxy } from "@vendetta/storage";

const { View, Text, ScrollView, TouchableOpacity, Image, TextInput, Switch } = ReactNative;

const TRASH_ICON = getAssetIDByName("TrashIcon");

const COLORS = {
    text: semanticColors?.TEXT_NORMAL ?? "#F2F3F5",
    muted: "#949BA4",
    danger: semanticColors?.TEXT_DANGER ?? "#F23F42",
};

interface OverrideEntry {
    id: string;
    userId: string;
    name: string;
    guildId?: string; // empty = all servers
    enabled?: boolean;
}

const UserStore = findByStoreName("UserStore");

function getUser(userId?: string): any {
    if (!userId || !UserStore) return null;
    try {
        return UserStore.getUser(userId) ?? null;
    } catch {
        return null;
    }
}

// Real avatar URL straight from the cached user object (preview only).
function getAvatarUrl(user: any): string | undefined {
    if (!user) return undefined;
    try {
        if (user.avatar) {
            const ext = user.avatar.startsWith("a_") ? "gif" : "png";
            return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.${ext}?size=128`;
        }
        const index = user.discriminator && user.discriminator !== "0"
            ? Number(user.discriminator) % 5
            : Number(BigInt(user.id) >> 22n) % 6;
        return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
    } catch {
        return undefined;
    }
}

function migrateStorage(): void {
    if (!Array.isArray(storage.overrides)) {
        storage.overrides = [];
    }
    // Always show at least one entry by default.
    if (storage.overrides.length === 0) {
        storage.overrides = [{ id: `${Date.now()}`, userId: "", name: "", guildId: "", enabled: true }];
    }
}

// Always assign a brand-new array so the settings screen re-renders.
function addEntry(): void {
    storage.overrides = [
        ...(storage.overrides ?? []),
        { id: `${Date.now()}-${Math.floor(Math.random() * 1000)}`, userId: "", name: "", guildId: "", enabled: true },
    ];
}

function removeEntry(id: string): void {
    storage.overrides = (storage.overrides as OverrideEntry[]).filter((e) => e.id !== id);
}

function updateEntry(id: string, patch: Partial<OverrideEntry>): void {
    storage.overrides = (storage.overrides as OverrideEntry[]).map((e) =>
        e.id === id ? { ...e, ...patch } : e
    );
}

const inputStyle = (color: string, mb: number) => ({
    color,
    backgroundColor: "rgba(120,120,128,0.16)",
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    marginBottom: mb,
    fontSize: 14,
});

function OverrideCard({ entry }: { entry: OverrideEntry }) {
    const isEnabled = entry.enabled !== false;
    const activeColor = isEnabled ? COLORS.text : COLORS.muted;

    const user = getUser(entry.userId);
    const avatar = getAvatarUrl(user);
    const originalName = user?.globalName || user?.username;
    const username = user?.username;

    return (
        <View
            style={{
                marginHorizontal: 12,
                marginBottom: 10,
                borderRadius: 12,
                overflow: "hidden",
                backgroundColor: "rgba(120,120,128,0.12)",
                paddingHorizontal: 10,
                paddingTop: 8,
                paddingBottom: 10,
            }}
        >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
                <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 1 }}>
                    {avatar ? (
                        <Image source={{ uri: avatar }} style={{ width: 36, height: 36, borderRadius: 18 }} />
                    ) : (
                        <View
                            style={{
                                width: 36,
                                height: 36,
                                borderRadius: 18,
                                backgroundColor: "rgba(120,120,128,0.24)",
                                alignItems: "center",
                                justifyContent: "center",
                            }}
                        >
                            <Text style={{ color: activeColor, fontSize: 14 }}>?</Text>
                        </View>
                    )}
                    <View style={{ marginLeft: 8, flexShrink: 1 }}>
                        <Text numberOfLines={1} style={{ color: COLORS.muted, fontSize: 11 }}>
                            Original: {originalName ?? "Unknown user"}
                            {username && originalName && username !== originalName ? ` (@${username})` : ""}
                        </Text>
                        <Text numberOfLines={1} style={{ color: activeColor, fontWeight: "600", fontSize: 13 }}>
                            New: {entry.name || "-"}
                        </Text>
                    </View>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center" }}>
                    <Switch
                        value={isEnabled}
                        onValueChange={(v: boolean) => updateEntry(entry.id, { enabled: v })}
                        style={{ marginRight: 12 }}
                    />
                    <TouchableOpacity onPress={() => removeEntry(entry.id)} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
                        {TRASH_ICON ? (
                            <Image source={TRASH_ICON} style={{ width: 18, height: 18, tintColor: COLORS.danger }} />
                        ) : (
                            <Text style={{ color: COLORS.danger, fontSize: 18, fontWeight: "700" }}>✕</Text>
                        )}
                    </TouchableOpacity>
                </View>
            </View>

            <Text style={{ color: activeColor, fontSize: 12, marginBottom: 1 }}>User ID</Text>
            <TextInput
                placeholder="123456789012345678"
                placeholderTextColor={COLORS.muted}
                value={entry.userId}
                onChangeText={(v: string) => updateEntry(entry.id, { userId: v.trim() })}
                style={inputStyle(activeColor, 6)}
            />

            <Text style={{ color: activeColor, fontSize: 12, marginBottom: 1 }}>New name</Text>
            <TextInput
                placeholder="Custom display name"
                placeholderTextColor={COLORS.muted}
                value={entry.name}
                onChangeText={(v: string) => updateEntry(entry.id, { name: v })}
                maxLength={32}
                style={inputStyle(activeColor, 6)}
            />

            <Text style={{ color: activeColor, fontSize: 12, marginBottom: 1 }}>Server ID (optional - empty = all servers)</Text>
            <TextInput
                placeholder="123456789012345678"
                placeholderTextColor={COLORS.muted}
                value={entry.guildId ?? ""}
                onChangeText={(v: string) => updateEntry(entry.id, { guildId: v.trim() })}
                style={inputStyle(activeColor, 0)}
            />
        </View>
    );
}

export default () => {
    useProxy(storage);
    migrateStorage();

    const overrides: OverrideEntry[] = storage.overrides ?? [];

    return (
        <ScrollView>
            <Text style={{ color: COLORS.muted, fontSize: 13, marginHorizontal: 16, marginTop: 10, marginBottom: 6 }}>
                Add as many users as you like below. For each one, enter their
                Discord User ID and the name you want to see on servers.
                Optionally limit it to one server by entering its Server ID.
                Use the switch to enable or disable an override without
                deleting it.
            </Text>

            {overrides.map((entry) => (
                <OverrideCard key={entry.id} entry={entry} />
            ))}

            <TouchableOpacity
                onPress={addEntry}
                activeOpacity={0.7}
                style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    marginHorizontal: 12,
                    marginTop: 2,
                    marginBottom: 16,
                    paddingVertical: 11,
                    borderRadius: 8,
                    backgroundColor: "#5865F2",
                }}
            >
                <Text style={{ color: "#FFFFFF", fontSize: 18, fontWeight: "700", marginRight: 6 }}>+</Text>
                <Text style={{ color: "#FFFFFF", fontWeight: "600", fontSize: 15 }}>Add user</Text>
            </TouchableOpacity>

            <View style={{ height: 24 }} />
        </ScrollView>
    );
};
