// Minimal loopback RFB 3.8 peer for noVNC and guacd. Wait for the client's
// framebuffer request and decode the actual input received by the server.
import { createServer } from 'node:net';

export class VncFixture {
	events = [];
	client;

	server = createServer((socket) => {
		let state = 0;
		let data = Buffer.alloc(0);
		let painted = false;
		socket.on('error', () => {});
		socket.write('RFB 003.008\n');
		socket.on('data', (chunk) => {
			data = Buffer.concat([data, chunk]);
			if (state === 0 && data.length >= 12) {
				if (data.subarray(0, 12).toString() !== 'RFB 003.008\n') return socket.destroy();
				state++;
				data = data.subarray(12);
				socket.write(Buffer.from([1, 1]));
			}
			if (state === 1 && data.length >= 1) {
				if (data[0] !== 1) return socket.destroy();
				state++;
				data = data.subarray(1);
				socket.write(Buffer.alloc(4));
			}
			if (state === 2 && data.length >= 1) {
				state++;
				this.events = [];
				this.client = socket;
				const name = Buffer.from('VNC loopback');
				const header = Buffer.from([
					0,
					64,
					0,
					48,
					32,
					24,
					0,
					1,
					0,
					255,
					0,
					255,
					0,
					255,
					16,
					8,
					0,
					0,
					0,
					0,
					0,
					0,
					0,
					name.length,
				]);
				socket.write(Buffer.concat([header, name]));
				data = data.subarray(1);
			}
			while (state === 3 && data.length > 0) {
				const message = data[0];
				if ((message === 2 && data.length < 4) || (message === 6 && data.length < 8)) return;
				const length =
					message === 2
						? 4 + 4 * data.readUInt16BE(2)
						: message === 6
							? 8 + data.readUInt32BE(4)
							: { 0: 20, 3: 10, 4: 8, 5: 6 }[message];
				if (!length) return socket.destroy();
				if (data.length < length) return;
				if (message === 3 && !painted) {
					painted = true;
					const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 0, 0, 64, 0, 48, 0, 0, 0, 0]);
					socket.write(
						Buffer.concat([header, Buffer.alloc(64 * 48 * 4, Buffer.from([0x34, 0x63, 0xaa, 0]))]),
					);
				}
				if (message === 4) this.events.push(['key', data[1], data.readUInt32BE(4)]);
				if (message === 5) this.events.push(['pointer', data[1], data.readUInt16BE(2), data.readUInt16BE(4)]);
				if (message === 6) this.events.push(['text', data.toString('latin1', 8, length)]);
				data = data.subarray(length);
			}
		});
	});

	clipboard(text) {
		const bytes = Buffer.from(text, 'latin1');
		const header = Buffer.alloc(8);
		header[0] = 3;
		header.writeUInt32BE(bytes.length, 4);
		this.client.write(Buffer.concat([header, bytes]));
	}
}
