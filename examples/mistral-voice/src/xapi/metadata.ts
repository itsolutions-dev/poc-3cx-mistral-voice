/**
 * Minimal reader for the OData CSDL document served at `/xapi/v1/$metadata`.
 * The script discovers entity, property and enum names from the PBX itself
 * instead of assuming them: field names are the unverified part.
 */

export interface CsdlProperty {
    name: string;
    type: string;
    kind: 'property' | 'navigation';
}

export interface CsdlEntityType {
    name: string;
    namespace: string;
    baseType: string | null;
    properties: CsdlProperty[];
}

export interface CsdlEnumType {
    name: string;
    namespace: string;
    members: string[];
}

export interface CsdlModel {
    /** Keyed by both short name and qualified name. */
    entityTypes: Map<string, CsdlEntityType>;
    enumTypes: Map<string, CsdlEnumType>;
    /** Entity set name -> qualified entity type name. */
    entitySets: Map<string, string>;
}

function attributes(source: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const m of source.matchAll(/([\w:.]+)\s*=\s*"([^"]*)"/g)) {
        if (m[1] !== undefined && m[2] !== undefined) out[m[1]] = m[2];
    }
    return out;
}

/** Iterates `<Tag attrs>body</Tag>` and `<Tag attrs/>` elements. */
function* elements(xml: string, tag: string): Generator<{ attrs: Record<string, string>; body: string }> {
    const re = new RegExp(`<${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}>)`, 'g');
    for (const m of xml.matchAll(re)) {
        yield { attrs: attributes(m[1] ?? ''), body: m[2] ?? '' };
    }
}

export function parseCsdl(xml: string): CsdlModel {
    const model: CsdlModel = { entityTypes: new Map(), enumTypes: new Map(), entitySets: new Map() };
    for (const schema of elements(xml, 'Schema')) {
        const namespace = schema.attrs['Namespace'] ?? '';
        for (const et of elements(schema.body, 'EntityType')) {
            const name = et.attrs['Name'];
            if (name === undefined) continue;
            const properties: CsdlProperty[] = [];
            for (const p of elements(et.body, 'Property')) {
                if (p.attrs['Name']) properties.push({ name: p.attrs['Name'], type: p.attrs['Type'] ?? '', kind: 'property' });
            }
            for (const p of elements(et.body, 'NavigationProperty')) {
                if (p.attrs['Name']) properties.push({ name: p.attrs['Name'], type: p.attrs['Type'] ?? '', kind: 'navigation' });
            }
            const entity: CsdlEntityType = { name, namespace, baseType: et.attrs['BaseType'] ?? null, properties };
            model.entityTypes.set(name, entity);
            model.entityTypes.set(`${namespace}.${name}`, entity);
        }
        for (const en of elements(schema.body, 'EnumType')) {
            const name = en.attrs['Name'];
            if (name === undefined) continue;
            const members = [...elements(en.body, 'Member')].flatMap((m) => (m.attrs['Name'] ? [m.attrs['Name']] : []));
            const enumType: CsdlEnumType = { name, namespace, members };
            model.enumTypes.set(name, enumType);
            model.enumTypes.set(`${namespace}.${name}`, enumType);
        }
        for (const container of elements(schema.body, 'EntityContainer')) {
            for (const es of elements(container.body, 'EntitySet')) {
                if (es.attrs['Name'] && es.attrs['EntityType']) model.entitySets.set(es.attrs['Name'], es.attrs['EntityType']);
            }
        }
    }
    return model;
}

/** Properties of a type including the inherited ones (base types first). */
export function allProperties(model: CsdlModel, typeName: string): CsdlProperty[] {
    const seen = new Set<string>();
    const chain: CsdlEntityType[] = [];
    let current = model.entityTypes.get(typeName) ?? null;
    while (current !== null && !seen.has(current.name)) {
        seen.add(current.name);
        chain.unshift(current);
        current = current.baseType === null ? null : (model.entityTypes.get(current.baseType) ?? null);
    }
    return chain.flatMap((t) => t.properties);
}

/** "Collection(Pbx.QueueAgent)" -> "Pbx.QueueAgent". */
export function elementType(type: string): string {
    const m = /^Collection\((.+)\)$/.exec(type);
    return m?.[1] ?? type;
}

export interface Discovery {
    queueSet: string | null;
    queueType: string | null;
    queueProperties: CsdlProperty[];
    /** Navigation property from a queue to its agents. */
    agentsNav: string | null;
    agentType: string | null;
    agentProperties: CsdlProperty[];
    /** Agent properties that look like a per-queue login state. */
    agentStatusFields: string[];
    userSet: string | null;
    userType: string | null;
    userProperties: CsdlProperty[];
    /** User property holding the queue login state (e.g. QueueStatus). */
    statusField: string | null;
    statusEnum: CsdlEnumType | null;
    /** Enum member meaning "logged in to queues". */
    loggedInValue: string | null;
    /** User property telling whether a device is registered (e.g. IsRegistered). */
    registeredField: string | null;
    /** Queue properties about what happens when nobody answers (relevant to the queue -> agent loop). */
    queueFallbackFields: string[];
}

function findSet(model: CsdlModel, preferredName: string, typeShortName: string): { set: string | null; type: string | null } {
    const direct = model.entitySets.get(preferredName);
    if (direct !== undefined) return { set: preferredName, type: direct };
    for (const [set, type] of model.entitySets) {
        if (type.split('.').pop() === typeShortName) return { set, type };
    }
    return { set: null, type: null };
}

const byName = (props: CsdlProperty[], ...names: string[]): CsdlProperty | undefined =>
    props.find((p) => names.some((n) => p.name.toLowerCase() === n.toLowerCase()));

export function discover(model: CsdlModel): Discovery {
    const queue = findSet(model, 'Queues', 'Queue');
    const queueProperties = queue.type === null ? [] : allProperties(model, queue.type);
    const agentsNavProp = queueProperties.find((p) => p.kind === 'navigation' && /agent/i.test(p.name) && !/manager/i.test(p.name));
    const agentType = agentsNavProp === undefined ? null : elementType(agentsNavProp.type);
    const agentProperties = agentType === null ? [] : allProperties(model, agentType);

    const user = findSet(model, 'Users', 'User');
    const userProperties = user.type === null ? [] : allProperties(model, user.type);
    const status = byName(userProperties, 'QueueStatus') ?? userProperties.find((p) => p.kind === 'property' && /queue.*status/i.test(p.name));
    const statusEnum = status === undefined ? null : (model.enumTypes.get(status.type) ?? null);
    const loggedInValue = statusEnum?.members.find((m) => /^logged_?in$/i.test(m)) ?? null;
    const registered = byName(userProperties, 'IsRegistered') ?? userProperties.find((p) => p.kind === 'property' && /registered/i.test(p.name) && /bool/i.test(p.type));

    return {
        queueSet: queue.set,
        queueType: queue.type,
        queueProperties,
        agentsNav: agentsNavProp?.name ?? null,
        agentType,
        agentProperties,
        agentStatusFields: agentProperties.filter((p) => p.kind === 'property' && /status|logged|login/i.test(p.name)).map((p) => p.name),
        userSet: user.set,
        userType: user.type,
        userProperties,
        statusField: status?.name ?? null,
        statusEnum,
        loggedInValue,
        registeredField: registered?.name ?? null,
        queueFallbackFields: queueProperties
            .filter((p) => /noanswer|no_answer|forward|fallback|timeout|nobody|break|outofoffice/i.test(p.name))
            .map((p) => p.name),
    };
}
