import { readFile } from "node:fs/promises";

export async function phoneFile(name, mimeType) {
  return { name, mimeType, buffer: await readFile(new URL(`./fixtures/phone/${name}`, import.meta.url)) };
}

// Hold one real decoder's completion, not its pixels or subsequent selections.
export async function holdPhotoDecode(page, select) {
  const gate = await page.evaluateHandle(() => {
    const decode = HTMLImageElement.prototype.decode, gate = {};
    HTMLImageElement.prototype.decode = async function () {
      HTMLImageElement.prototype.decode = decode;
      await decode.call(this);
      await new Promise(resolve => { gate.release = resolve; });
    };
    return gate;
  });
  await select();
  await page.waitForFunction(gate => !!gate.release, gate);
  return async () => {
    await gate.evaluate(gate => gate.release());
    await gate.dispose();
  };
}

export async function motionPhoto({ legacy = false, gain = false, tail, padding = 0, records = Buffer.alloc(0) } = {}) {
  const { buffer: cover } = await phoneFile("cover.jpg", "image/jpeg");
  const clip = tail ?? (await phoneFile("green.mp4", "video/mp4")).buffer;
  const entry = (semantic, mime, length, padding) => `<rdf:li rdf:parseType="Resource"><C:Item I:Semantic="${semantic}" I:Mime="${mime}" I:Length="${length}" I:Padding="${padding}"/></rdf:li>`;
  const directory = `<C:Directory><rdf:Seq>${entry("Primary", "image/jpeg", 0, padding)}${gain ? entry("GainMap", "image/jpeg", cover.length, 0) : ""}${entry("MotionPhoto", "video/mp4", clip.length, 0)}</rdf:Seq></C:Directory>`;
  const xml = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:G="http://ns.google.com/photos/1.0/camera/" xmlns:C="http://ns.google.com/photos/1.0/container/" xmlns:I="http://ns.google.com/photos/1.0/container/item/" ${legacy ? `G:MicroVideo="1" G:MicroVideoVersion="1" G:MicroVideoOffset="${clip.length}"` : `G:MotionPhoto="1" G:MotionPhotoVersion="1" G:MotionPhotoPresentationTimestampUs="0"`}>${legacy ? "" : directory}</rdf:Description></rdf:RDF></x:xmpmeta>`;
  const packet = Buffer.from(`http://ns.adobe.com/xap/1.0/\0${xml}`);
  const marker = Buffer.from([255, 225, 0, 0]);
  marker.writeUInt16BE(packet.length + 2, 2);
  return { name: "synthetic.MP.jpg", mimeType: "image/jpeg", buffer: Buffer.concat([
    cover.subarray(0, 2), marker, packet, cover.subarray(2), Buffer.alloc(padding), ...(gain ? [cover] : []), records, clip,
  ]) };
}
