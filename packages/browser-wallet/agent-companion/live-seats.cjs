// Several agents on one computer. Each one has requests, limits, history and a wallet connection of its own.
// This keeps them apart, but it is no wall between programs: every program of the same user could pose as another one.
const { service } = require('./live-service.cjs');
const { requireThat } = require('./policy.cjs');
/** The only agent of earlier versions. Its journal stays where it was. */
const first = 'main';

/** `labels` names the agents that can connect. The storage takes the name of the agent next to its state. */
function seats({ labels, client, load, save, names, ...options }) {
    const open = new Map();
    const known = () => [...new Set([first, ...names()])];
    /** An agent that was connected by an earlier version, which did not tell agents apart, keeps its connection. */
    const moved = (agent) => !names().includes(agent) && load(first)?.app === labels[agent];
    function find(agent, role) {
        if (agent === undefined) {
            // Settings of an earlier version do not name the agent.
            const others = names().filter((n) => n !== first);
            return role === 'agent' && !load(first)?.app && others.length === 1 ? others[0] : first;
        }
        requireThat(typeof agent === 'string', 'invalid_input');
        if (role !== 'agent') {
            requireThat(known().includes(agent), 'not_found');
            return agent;
        }
        requireThat(agent === first || Object.hasOwn(labels, agent), 'unknown_agent');
        return agent !== first && moved(agent) ? first : agent;
    }
    function seat(name) {
        if (!open.has(name))
            open.set(name, service({ ...options, client, load: () => load(name), save: (state) => save(state, name) }));
        return open.get(name);
    }
    async function hello() {
        const request = { role: 'wallet', op: 'hello' };
        const agents = [];
        for (const agent of known()) {
            const { requested, connected } = await seat(agent).dispatch(request);
            agents.push({ agent, requested, connected });
        }
        // A wallet of an earlier version reads only the first one.
        return { client, requested: agents[0].requested, connected: agents[0].connected, agents };
    }
    async function dispatch({ agent, ...request }) {
        if (request.role === 'wallet' && request.op === 'hello') return hello();
        return seat(find(agent, request.role)).dispatch(request);
    }
    return { dispatch };
}
module.exports = { seats };
