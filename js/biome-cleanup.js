function biomeDefinition(path) {
    const match = /(?:^|\/)data\/([a-z0-9_.-]+)\/worldgen\/biome\/([a-z0-9_./-]+)\.json$/.exec(path);
    return match ? `${match[1]}:${match[2]}` : null;
}

async function findRemovedBiomes(entries, worldRoot, datapacks, selectedDatapacks) {
    const selected = new Set();
    const retained = new Set();
    const worldEntries = new Map(
        entries
            .filter(([, entry]) => !entry.dir)
            .map(([path, entry]) => [normalizePath(path).slice(worldRoot.length), entry])
    );

    for (const pack of datapacks) {
        const target = selectedDatapacks.has(pack) ? selected : retained;
        let paths;

        if (isZippedDatapackPath(pack)) {
            const entry = worldEntries.get(pack);
            if (!entry) throw new Error(`Cannot inspect datapack: ${pack}`);
            const archive = await JSZip.loadAsync(await entry.async("uint8array"));
            paths = Object.values(archive.files).filter(file => !file.dir).map(file => file.name);
        } else {
            paths = [...worldEntries.keys()]
                .filter(path => path.startsWith(pack))
                .map(path => path.slice(pack.length));
        }

        for (const path of paths) {
            const id = biomeDefinition(normalizePath(path));
            if (id) target.add(id);
        }
    }
    return new Set(
        [...selected].filter(id => !id.startsWith("minecraft:") && !retained.has(id))
    );
}

function replaceBiomePalette(biomes, replacements) {
    const { NbtList, NbtString, NbtLongArray, NbtType } = deepslate;
    if (!biomes.hasList("palette", NbtType.String)) throw new Error("Invalid biome palette");
    const palette = biomes.getList("palette", NbtType.String);
    const names = palette.getItems().map(tag => tag.getAsString());
    if (!names.some(name => replacements.has(name))) return false;

    const unique = [];
    const mapping = names.map(name => {
        const replacement = replacements.has(name) ? "minecraft:the_void" : name;
        let index = unique.indexOf(replacement);
        if (index < 0) index = unique.push(replacement) - 1;
        return index;
    });

    if (names.length > 1) {
        const data = biomes.get("data");
        if (!(data instanceof NbtLongArray)) throw new Error("Missing biome palette data");
        const oldBits = Math.max(1, Math.ceil(Math.log2(names.length)));
        const oldPerLong = Math.floor(64 / oldBits);
        if (data.length !== Math.ceil(64 / oldPerLong)) throw new Error("Invalid biome palette data");

        const newBits = Math.max(1, Math.ceil(Math.log2(unique.length)));
        const newPerLong = Math.floor(64 / newBits);
        const packed = Array(Math.ceil(64 / newPerLong)).fill(0n);
        const mask = (1n << BigInt(oldBits)) - 1n;

        for (let i = 0; i < 64; i += 1) {
            const value = BigInt.asUintN(64, data.get(Math.floor(i / oldPerLong)).toBigInt());
            const oldIndex = Number((value >> BigInt((i % oldPerLong) * oldBits)) & mask);
            if (oldIndex >= mapping.length) throw new Error("Invalid biome palette index");
            packed[Math.floor(i / newPerLong)] |= BigInt(mapping[oldIndex]) << BigInt((i % newPerLong) * newBits);
        }
        if (unique.length === 1) biomes.delete("data");
        else biomes.set("data", new NbtLongArray(packed.map(value => BigInt.asIntN(64, value))));
    }

    biomes.set("palette", new NbtList(unique.map(name => new NbtString(name))));
    return true;
}

async function replaceRegionBiomes(bytes, replacements) {
    const region = readRegionFile(bytes);
    if (!region) throw new Error("Unsupported or invalid region file");

    const changed = new Map();

    for (const record of region.records.values()) {
        const raw = await decompressNbt(record.payload, record.compression);
        const file = deepslate.NbtFile.read(raw, { compression: "none" });
        if (!file.root.hasList("sections", deepslate.NbtType.Compound)) throw new Error("Unsupported chunk sections");

        let modified = false;
        for (const section of file.root.getList("sections").getItems()) {
            if (section.hasCompound("biomes")) {
                modified = replaceBiomePalette(section.getCompound("biomes"), replacements) || modified;
            }
        }

        if (!modified) continue;

        const stream = new Blob([file.write()]).stream().pipeThrough(new CompressionStream("deflate"));
        const payload = new Uint8Array(await new Response(stream).arrayBuffer());
        const count = Math.ceil((payload.length + 5) / 4096);
        if (count > 255) throw new Error("Chunk exceeds region size limit");
        const chunk = new Uint8Array(count * 4096);
        new DataView(chunk.buffer).setUint32(0, payload.length + 1);
        chunk[4] = 2;
        chunk.set(payload, 5);
        changed.set(record.index, chunk);
    }

    if (!changed.size) return null;

    const total = 2 + [...region.records.values()].reduce(
        (sum, record) => sum + (changed.get(record.index)?.length / 4096 || record.sectorCount),
        0
    );
    if (total > 0xffffff) throw new Error("Region exceeds sector limit");
    const output = new Uint8Array(total * 4096);
    const view = new DataView(output.buffer);
    let sector = 2;

    for (const record of region.records.values()) {
        const chunk = changed.get(record.index) || bytes.subarray(
            record.sectorOffset * 4096,
            (record.sectorOffset + record.sectorCount) * 4096
        );
        view.setUint32(record.index * 4, (sector << 8) | (chunk.length / 4096));
        view.setUint32(4096 + record.index * 4, record.timestamp);
        output.set(chunk, sector * 4096);
        sector += chunk.length / 4096;
    }

    return output;
}
