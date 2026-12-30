import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { ClientFactory, ClientFactoryOptions } from '@a2a-js/sdk/client';
import { Message, Role } from '@a2a-js/sdk';

export async function sendTask(url, instruction, onStatus = () => {}) {
    const client = await new ClientFactory(ClientFactoryOptions.default)
        .createFromUrl(url, '/.well-known/agent-card.json');
    const parts = [];
    for await (const event of client.sendMessageStream({
        message: Message.fromJSON({
            messageId: randomUUID(), role: Role.ROLE_USER, parts: [{ text: instruction }], metadata: {},
        }),
    })) {
        const payload = event.payload;
        if (payload?.$case === 'artifactUpdate') {
            for (const part of payload.value.artifact?.parts || []) {
                if (part.content?.$case === 'text') parts.push(part.content.value);
            }
        }
        if (payload?.$case === 'statusUpdate' && payload.value.status?.state) onStatus(payload.value.status.state);
    }
    return parts.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [, , port, ...words] = process.argv;
    const portNumber = Number(port);
    if (!Number.isInteger(portNumber) || portNumber < 1024 || portNumber > 65535 || !words.length) {
        throw new Error('Provide a workspace worker port and a task.');
    }
    console.log(await sendTask('http://127.0.0.1:' + portNumber, words.join(' '), state => console.log('Task state', state)));
}
