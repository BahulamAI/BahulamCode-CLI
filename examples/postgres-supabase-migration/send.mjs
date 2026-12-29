import { randomUUID } from 'node:crypto';
import { ClientFactory, ClientFactoryOptions } from '@a2a-js/sdk/client';
import { Message, Role } from '@a2a-js/sdk';

const [, , port, ...words] = process.argv;
const portNumber = Number(port);
if (!Number.isInteger(portNumber) || portNumber < 1024 || portNumber > 65535 || !words.length) {
    throw new Error('Provide a workspace worker port and a task.');
}
const client = await new ClientFactory(ClientFactoryOptions.default)
    .createFromUrl('http://127.0.0.1:' + portNumber, '/.well-known/agent-card.json');
for await (const event of client.sendMessageStream({
    message: Message.fromJSON({
        messageId: randomUUID(), role: Role.ROLE_USER, parts: [{ text: words.join(' ') }], metadata: {},
    }),
})) {
    const payload = event.payload;
    if (payload?.$case === 'artifactUpdate') {
        for (const part of payload.value.artifact?.parts || []) {
            if (part.content?.$case === 'text') console.log(part.content.value);
        }
    }
    if (payload?.$case === 'statusUpdate') {
        const state = payload.value.status?.state;
        if (state) console.log('Task state', state);
    }
}
