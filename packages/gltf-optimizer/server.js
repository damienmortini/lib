import { once } from 'node:events';
import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';

import { Server } from '@damienmortini/server';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTMeshoptCompression, KHRDracoMeshCompression } from '@gltf-transform/extensions';
import { dedup, quantize, unpartition, weld } from '@gltf-transform/functions';

// `quantize` relies on an extension the file must declare, and only registered ones are written.
// The two compressions need a codec: unregistered, a file's uncompressed fallback is read instead.
const io = new NodeIO().registerExtensions(
  ALL_EXTENSIONS.filter(extension => extension !== EXTMeshoptCompression && extension !== KHRDracoMeshCompression),
);

/**
 * Answers a posted glTF JSON, its buffers and images embedded, with the optimized GLB. The secure
 * server refuses every POST it does not proxy, so the optimizer listens on a port of its own
 * behind it.
 */
const optimizerServer = createServer(async (request, response) => {
  if (request.method !== 'POST') {
    response.writeHead(405, { allow: 'POST' }).end();
    return;
  }

  try {
    const document = await io.readJSON({
      json: await json(request),
      resources: {},
    });
    if (document.getRoot().listTextures().some(texture => !texture.getImage())) {
      throw new Error('Every image must be embedded: one left out would make the GLB unreadable.');
    }

    await document.transform(
      weld(),
      quantize(),
      dedup(),
      // A GLB holds a single buffer.
      unpartition(),
    );

    const glb = await io.writeBinary(document);
    response.writeHead(200, { 'content-type': 'model/gltf-binary' }).end(glb);
  }
  catch (error) {
    console.error(error);
    response.writeHead(500).end();
  }
});

optimizerServer.listen(0, '127.0.0.1');
await once(optimizerServer, 'listening');

await new Server({
  watch: true,
  proxy: { '/optimize': `http://127.0.0.1:${optimizerServer.address().port}` },
}).ready;
