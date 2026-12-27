import { Server } from '@damienmortini/server';
import { WebSocketServer } from 'ws';

/**
 * Accepts the graph's WebSockets on `wss://localhost:3060`. The secure server refuses every
 * upgrade it does not proxy, so the WebSocket server listens on a port of its own behind it.
 */
export default class GraphServer {
  constructor() {
    const webSocketServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });

    webSocketServer.on('connection', function connection(webSocket) {
      // Unheard, a client's malformed frame would end the process.
      webSocket.on('error', console.error);

      webSocket.on('message', function message(data) {
        console.log('received: %s', data);
      });

      webSocket.send('something');
    });

    webSocketServer.on('listening', () => {
      new Server({
        port: 3060,
        proxy: { '/': `http://127.0.0.1:${webSocketServer.address().port}` },
      });
    });
  }
}
