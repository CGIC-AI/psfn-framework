import type { TextChannel } from './bridge.js';

/** An open WebSocket as a channel for a controller. Opening it, and asking the person first, is up to the page. */
export function socketChannel(socket: WebSocket): TextChannel {
  return {
    send(text) { socket.send(text); },
    onMessage(listener) { socket.addEventListener('message', (event) => { listener(event.data); }); },
    onClose(listener) { socket.addEventListener('close', () => { listener(); }); },
    // A page may close with 1000 or with a number of its own, so 1002 becomes 4002.
    close(code, reason) { socket.close(code === 1000 ? code : code + 3000, reason); },
    get backlog() { return socket.bufferedAmount; },
  };
}
