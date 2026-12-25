//! Several participants draw on the SAME tile of the SAME layer through a relay with random
//! latency and dropped links. Everyone must end up with the same picture and no stroke may vanish.

use crate::collab::{
    encode_tile_packet_for, rebase_finished_stroke, rebase_tile, CollabShadow, DirtyTiles,
};
use crate::document::{CanvasColorMode, CanvasDimensions, Document};
use crate::tiles::{
    CowTileDelta, RectI32, TileCoord, TileData, TileFormat, TileKind, BYTES_32BIT,
};
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;

const SIZE: u32 = 512;

struct Rng(u64);
impl Rng {
    fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % n
    }
}

fn new_doc() -> Document {
    Document::new_blank(
        "doc-shadow",
        "Shadow",
        CanvasDimensions {
            width: SIZE,
            height: SIZE,
            dpi: 72,
        },
        CanvasColorMode::Color,
        "transparent",
        60.0,
        50,
    )
}

type Captured = Vec<(TileCoord, Option<Arc<TileData>>, u32)>;

enum Up {
    Tile { coord: TileCoord, packet: Vec<u8>, base: u32, token: u32 },
}

enum Down {
    Tile { packet: Vec<u8>, version: u32 },
    Verdict { coord: TileCoord, token: u32, accepted: Option<u32> },
}

struct Client {
    doc: Document,
    shadow: CollabShadow,
    lid: String,
    /// Peer id: stays the same across reconnects.
    peer: usize,
    /// Operations whose pixels are captured but which the UI thread has not encoded yet.
    ui: Vec<(u64, Captured)>,
    up: VecDeque<(u64, Up)>,
    down: VecDeque<(u64, Down)>,
    latency: u64,
    online: bool,
    seen: u32,
}

impl Client {
    fn new(latency: u64) -> Self {
        let doc = new_doc();
        let lid = doc.active_layer_id.clone().unwrap();
        let shadow = CollabShadow::new(&doc, true);
        Self {
            doc,
            shadow,
            lid,
            peer: latency as usize,
            ui: Vec::new(),
            up: VecDeque::new(),
            down: VecDeque::new(),
            latency,
            online: true,
            seen: 0,
        }
    }

    fn capture(&mut self, at: u64, coords: &[TileCoord]) {
        let grid = &self.doc.layer(&self.lid).unwrap().grid;
        let tiles = coords
            .iter()
            .map(|c| (*c, grid.tiles.get(c).cloned(), self.shadow.base_of(&self.lid, *c)))
            .collect();
        self.ui.push((at, tiles));
    }

    fn send_dirty(&mut self, now: u64, dirty: DirtyTiles) {
        for (_, coords) in dirty {
            self.capture(now, &coords);
        }
    }

    fn encode_due(&mut self, now: u64, rng: &mut Rng) {
        while let Some(i) = self.ui.iter().position(|u| u.0 <= now) {
            let tiles = self.ui.remove(i).1;
            if !self.online {
                continue;
            }
            let last = self.up.back().map_or(0, |m| m.0);
            let at = last.max(now + self.latency + rng.below(self.latency + 1));
            for o in self.shadow.prepare_send(&self.doc, &self.lid, tiles) {
                let packet =
                    encode_tile_packet_for(o.coord, o.tile.as_deref(), TileFormat::Color32Bit, None)
                        .unwrap();
                self.up.push_back((
                    at,
                    Up::Tile { coord: o.coord, packet, base: o.base, token: o.token },
                ));
            }
        }
    }

    fn paint(&mut self, now: u64, rng: &mut Rng, rect: RectI32, px: [u8; 4]) {
        let bytes: Vec<u8> = px.repeat((rect.width * rect.height) as usize);
        self.doc
            .layer_mut(&self.lid)
            .unwrap()
            .grid
            .write_rgba8_rect(&bytes, rect, 128, None)
            .unwrap();
        let mut coords = Vec::new();
        for ty in rect.y / 256..=(rect.y + rect.height as i32 - 1) / 256 {
            for tx in rect.x / 256..=(rect.x + rect.width as i32 - 1) / 256 {
                coords.push(TileCoord::new(tx, ty));
            }
        }
        // Operations of one participant are encoded in the order they happened.
        let last = self.ui.iter().map(|u| u.0).max().unwrap_or(0);
        self.capture(last.max(now + rng.below(12)), &coords);
    }

    fn pixels(&self) -> Vec<u8> {
        self.doc
            .layer(&self.lid)
            .unwrap()
            .grid
            .read_rgba8_rect(RectI32::new(0, 0, SIZE, SIZE), false, None)
            .unwrap()
    }
}

#[derive(Default)]
struct Relay {
    version: u32,
    heads: HashMap<TileCoord, (u32, usize)>,
    log: Vec<(u32, usize, Vec<u8>)>,
    refused: usize,
}

/// One tick: uploads reach the relay, which orders them, checks their base and fans them out.
fn step(clients: &mut [Client], relay: &mut Relay, now: u64, rng: &mut Rng) {
    for i in 0..clients.len() {
        clients[i].encode_due(now, rng);
        while clients[i].up.front().is_some_and(|m| m.0 <= now) {
            let (_, Up::Tile { coord, packet, base, token }) = clients[i].up.pop_front().unwrap();
            let push = |c: &mut Client, m: Down, rng: &mut Rng| {
                let last = c.down.back().map_or(0, |m| m.0);
                let at = last.max(now + c.latency + rng.below(c.latency + 1));
                c.down.push_back((at, m));
            };
            let peer = clients[i].peer;
            let ok = relay
                .heads
                .get(&coord)
                .is_none_or(|(v, writer)| *v <= base || *writer == peer);
            if ok {
                relay.version += 1;
                relay.heads.insert(coord, (relay.version, peer));
                relay.log.push((relay.version, peer, packet.clone()));
                for (j, c) in clients.iter_mut().enumerate() {
                    if c.online && j != i {
                        let m = Down::Tile { packet: packet.clone(), version: relay.version };
                        push(c, m, rng);
                    }
                }
            } else {
                relay.refused += 1;
            }
            let accepted = ok.then_some(relay.version);
            push(&mut clients[i], Down::Verdict { coord, token, accepted }, rng);
        }
    }
    for c in clients.iter_mut() {
        while c.down.front().is_some_and(|m| m.0 <= now) {
            let lid = c.lid.clone();
            match c.down.pop_front().unwrap().1 {
                Down::Verdict { coord, token, accepted } => {
                    c.seen = c.seen.max(accepted.unwrap_or(0));
                    c.shadow.verdict(&lid, coord, token, accepted);
                }
                Down::Tile { packet, version } => {
                    c.seen = version;
                    let (info, resend) = c
                        .shadow
                        .apply_remote(&mut c.doc, &lid, &packet, version, None)
                        .unwrap();
                    if resend {
                        c.capture(now + rng.below(6), &[TileCoord::new(info.tx, info.ty)]);
                    }
                }
            }
        }
    }
}

fn settle(clients: &mut [Client], relay: &mut Relay, mut now: u64, rng: &mut Rng) {
    let start = now;
    while clients
        .iter()
        .any(|c| !c.up.is_empty() || !c.down.is_empty() || !c.ui.is_empty())
    {
        now += 1;
        step(clients, relay, now, rng);
        assert!(now - start < 200_000, "participants keep correcting each other forever");
    }
}

fn assert_all_same_and_complete(clients: &[Client], strokes: &[(RectI32, [u8; 4])], seed: u64) {
    let first = clients[0].pixels();
    for (i, c) in clients.iter().enumerate().skip(1) {
        assert!(c.pixels() == first, "seed {seed}: participant {i} sees another picture");
    }
    for (n, (r, _)) in strokes.iter().enumerate() {
        for y in r.y..r.bottom() {
            for x in r.x..r.right() {
                let o = ((y as u32 * SIZE + x as u32) * 4) as usize;
                let px: [u8; 4] = first[o..o + 4].try_into().unwrap();
                let explained = strokes.iter().any(|(q, c)| {
                    x >= q.x && x < q.right() && y >= q.y && y < q.bottom() && *c == px
                });
                assert!(explained, "seed {seed}: stroke {n} lost pixel {x},{y}: {px:?}");
            }
        }
    }
}

fn random_stroke(rng: &mut Rng, n: usize) -> (RectI32, [u8; 4]) {
    let rect = RectI32::new(
        rng.below(330) as i32,
        rng.below(330) as i32,
        8 + rng.below(40) as u32,
        8 + rng.below(40) as u32,
    );
    // Cube corners: replacing one by another is unambiguous full coverage.
    let bit = |b: usize| if n >> b & 1 == 1 { 255 } else { 0 };
    (rect, [bit(0), bit(1), bit(2), 255])
}

/// A peer paints on the layer while it is being transformed or retouched here: the result of the
/// tool and the peer's stroke must both survive, and undo must not take the peer's stroke away.
#[test]
fn peer_tiles_wait_for_a_modal_tool_and_merge_with_its_result() {
    use crate::collab::LayerHold;
    let mut rng = Rng(5);
    let full = RectI32::new(0, 0, 256, 256);
    let mut c = Client::new(5);
    c.doc.id = "doc-shadow-modal".into();
    c.shadow = CollabShadow::new(&c.doc, true);
    let mut peer = Client::new(9);
    let at = TileCoord::new(0, 0);
    let read = |d: &Document, lid: &str, x: u32, y: u32| {
        let px = d.layer(lid).unwrap().grid.read_rgba8_rect(full, false, None).unwrap();
        let o = ((y * 256 + x) * 4) as usize;
        [px[o], px[o + 1], px[o + 2], px[o + 3]]
    };
    let (red, blue) = ([255, 0, 0, 255], [0, 0, 255, 255]);
    let old = c.doc.layer(&c.lid).unwrap().grid.tiles.clone();

    let hold = LayerHold::new(&c.doc.id, vec![c.lid.clone()]);
    c.paint(0, &mut rng, RectI32::new(10, 10, 20, 20), red);
    peer.paint(0, &mut rng, RectI32::new(100, 100, 20, 20), blue);
    let tile = peer.doc.layer(&peer.lid).unwrap().grid.tiles.get(&at).cloned();
    let packet = encode_tile_packet_for(at, tile.as_deref(), TileFormat::Color32Bit, None).unwrap();
    let lid = c.lid.clone();
    let (_, resend) = c.shadow.apply_remote(&mut c.doc, &lid, &packet, 7, None).unwrap();
    assert!(!resend, "half-finished work must not be sent");
    assert_eq!(read(&c.doc, &lid, 105, 105), [0; 4], "the tool still owns the layer");
    assert!(c.shadow.flush(&mut c.doc, None).0.is_empty());
    assert!(c.shadow.resume(&mut c.doc, None).is_empty(), "reconnect must not send it either");

    // Joining guests and checksums see the room, not the tool.
    let mut copy = c.doc.clone_cow_snapshot();
    c.shadow.show_room_state(&mut copy, None);
    assert_eq!(read(&copy, &lid, 105, 105), blue);
    assert_eq!(read(&copy, &lid, 15, 15), [0; 4]);

    drop(hold);
    let (changed, resend) = c.shadow.flush(&mut c.doc, None);
    assert_eq!(changed, vec![lid.clone()]);
    assert_eq!(resend[&lid], vec![at]);
    assert_eq!(read(&c.doc, &lid, 105, 105), blue);
    assert_eq!(read(&c.doc, &lid, 15, 15), red);

    // Cancelled tool: the old tiles come back and only the peer's work is added.
    let mut c = Client::new(5);
    c.doc.id = "doc-shadow-modal-cancel".into();
    c.shadow = CollabShadow::new(&c.doc, true);
    let lid = c.lid.clone();
    let hold = LayerHold::new(&c.doc.id, vec![lid.clone()]);
    c.paint(0, &mut rng, RectI32::new(10, 10, 20, 20), red);
    c.shadow.apply_remote(&mut c.doc, &lid, &packet, 7, None).unwrap();
    c.doc.layer_mut(&lid).unwrap().grid.tiles = old;
    drop(hold);
    let (_, resend) = c.shadow.flush(&mut c.doc, None);
    assert!(resend.is_empty());
    assert_eq!(read(&c.doc, &lid, 105, 105), blue);
    assert_eq!(read(&c.doc, &lid, 15, 15), [0; 4]);
}

#[test]
fn simultaneous_strokes_on_one_tile_converge_and_none_is_lost() {
    for seed in 1..=40u64 {
        let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let mut clients = vec![Client::new(5), Client::new(60), Client::new(140)];
        let (mut relay, mut strokes) = (Relay::default(), Vec::new());
        for now in 0..1500u64 {
            for i in 0..clients.len() {
                if rng.below(60) == 0 {
                    let (r, px) = random_stroke(&mut rng, strokes.len());
                    strokes.push((r, px));
                    clients[i].paint(now, &mut rng, r, px);
                }
            }
            step(&mut clients, &mut relay, now, &mut rng);
        }
        settle(&mut clients, &mut relay, 1500, &mut rng);
        assert!(strokes.len() > 30 && relay.refused > 5, "the test must provoke conflicts");
        assert_all_same_and_complete(&clients, &strokes, seed);
        for c in &mut clients {
            assert!(c.shadow.resume(&mut c.doc, None).is_empty(), "seed {seed}: unsent work left");
        }
    }
}

#[test]
fn strokes_drawn_while_the_link_is_down_reach_the_room_after_reconnect() {
    for seed in 1..=40u64 {
        let mut rng = Rng(seed.wrapping_mul(0xD134_2543_DE82_EF95));
        let mut clients = vec![Client::new(5), Client::new(60), Client::new(140)];
        let (mut relay, mut strokes) = (Relay::default(), Vec::new());
        for now in 0..1800u64 {
            if now == 500 {
                // Everything on its way down is lost; what is on its way up may still arrive.
                let c = &mut clients[2];
                c.online = false;
                c.down.clear();
                if seed % 2 == 0 {
                    c.up.clear();
                }
            }
            if now == 1200 {
                let c = &mut clients[2];
                c.down.clear();
                // The replay skips superseded versions. The WebSocket relay also returns the own
                // operations of the lost connection, the P2P hub does not.
                let missed: Vec<_> = relay.log.iter().filter(|l| l.0 > c.seen).cloned().collect();
                for (i, (version, writer, p)) in missed.iter().enumerate() {
                    let superseded = missed[i + 1..].iter().any(|(_, _, later)| later[..8] == p[..8]);
                    if superseded || (seed % 4 < 2 && *writer == c.peer) {
                        continue;
                    }
                    let m = Down::Tile { packet: p.clone(), version: *version };
                    c.down.push_back((now + c.latency, m));
                }
                c.online = true;
                // Offline work goes out at once, without waiting for the replay.
                let dirty = c.shadow.resume(&mut c.doc, None);
                c.send_dirty(now, dirty);
            }
            for i in 0..clients.len() {
                if rng.below(80) == 0 {
                    let (r, px) = random_stroke(&mut rng, strokes.len());
                    strokes.push((r, px));
                    clients[i].paint(now, &mut rng, r, px);
                }
            }
            step(&mut clients, &mut relay, now, &mut rng);
        }
        settle(&mut clients, &mut relay, 1800, &mut rng);
        assert_all_same_and_complete(&clients, &strokes, seed);
    }
}

#[test]
fn offline_work_survives_a_full_document_replacement() {
    let mut rng = Rng(7);
    let mut c = Client::new(1);
    c.online = false;
    c.paint(0, &mut rng, RectI32::new(10, 10, 20, 20), [255, 0, 0, 255]);
    c.shadow.stash_offline(&c.doc, None);

    // The room's snapshot arrives as a fresh document that already has a peer's stroke.
    let mut peer = Client::new(1);
    peer.paint(0, &mut rng, RectI32::new(100, 100, 20, 20), [0, 0, 255, 255]);
    let mut fresh = CollabShadow::new(&peer.doc, true);
    fresh.take_offline_from(&mut c.shadow);
    let dirty = fresh.resume(&mut peer.doc, None);
    assert_eq!(dirty[&peer.lid], vec![TileCoord::new(0, 0)]);
    let px = peer.pixels();
    let at = |x: usize, y: usize| px[(y * SIZE as usize + x) * 4..][..4].to_vec();
    assert_eq!(at(15, 15), [255, 0, 0, 255]);
    assert_eq!(at(110, 110), [0, 0, 255, 255]);
}

fn tile(px: [u8; 4]) -> Option<Arc<TileData>> {
    (px[3] > 0).then(|| {
        let raw = px.repeat(BYTES_32BIT / 4);
        Arc::new(TileData::from_raw_auto_compact(TileFormat::Color32Bit, TileKind::Raster, raw))
    })
}

fn rebased(b: [u8; 4], m: [u8; 4], t: [u8; 4]) -> [u8; 4] {
    rebase_tile(TileFormat::Color32Bit, &tile(b), &tile(m), &tile(t), None)
        .map_or([0; 4], |t| t.to_rgba8(None, false).unwrap()[..4].try_into().unwrap())
}

#[test]
fn both_sides_touching_a_pixel_composites_instead_of_cutting_a_hole() {
    let near = |a: [u8; 4], b: [u8; 4]| a.iter().zip(b).all(|(x, y)| x.abs_diff(y) <= 3);
    let clear = [0; 4];
    // A faint airbrush edge over a peer's solid blue stroke keeps the blue.
    assert!(near(rebased(clear, [255, 0, 0, 26], [0, 0, 255, 255]), [26, 0, 229, 255]));
    // A soft black edge on white paper blends over a peer's red, a solid stroke covers it.
    assert!(near(
        rebased([255; 4], [204, 204, 204, 255], [255, 0, 0, 255]),
        [204, 5, 5, 255]
    ));
    assert_eq!(rebased([255; 4], [90, 90, 90, 255], [255, 0, 0, 255]), [90, 90, 90, 255]);
    // Opaque paint wins; erasing erases the peer's paint as well.
    assert_eq!(rebased(clear, [9, 8, 7, 255], [0, 0, 255, 255]), [9, 8, 7, 255]);
    assert_eq!(rebased([9, 9, 9, 255], clear, [0, 0, 255, 255]), clear);
    assert!(near(rebased([9, 9, 9, 255], [9, 9, 9, 128], [0, 0, 255, 255]), [0, 0, 255, 128]));
}

#[test]
fn a_stroke_finished_over_a_changed_tile_keeps_the_peer_and_undoes_only_itself() {
    let c = TileCoord::new(0, 0);
    let mut doc = new_doc();
    let lid = doc.active_layer_id.clone().unwrap();
    let grid = &mut doc.layer_mut(&lid).unwrap().grid;
    let half = |left: [u8; 4], right: [u8; 4]| {
        let row: Vec<u8> = [left.repeat(128), right.repeat(128)].concat();
        Some(Arc::new(TileData::from_raw_auto_compact(
            TileFormat::Color32Bit,
            TileKind::Raster,
            row.repeat(256),
        )))
    };
    let (red, blue, none) = ([255, 0, 0, 255], [0, 0, 255, 255], [0; 4]);
    let (mine, theirs) = (half(red, none), half(none, blue));
    grid.set_tile(c, mine.clone().unwrap());
    let mut deltas = vec![CowTileDelta {
        layer_id: lid,
        kind: TileKind::Raster,
        coord: c,
        before: None,
        after: mine,
        remote_epoch: 0,
    }];
    let now = HashMap::from([(c, theirs.clone())]);
    rebase_finished_stroke(grid, &mut deltas, &mut Vec::new(), &now, |_| None, None);
    let raw = |t: &Option<Arc<TileData>>| t.as_ref().unwrap().to_rgba8(None, false).unwrap();
    assert!(raw(&deltas[0].after) == raw(&half(red, blue)));
    assert!(raw(&deltas[0].before) == raw(&theirs));
    assert!(raw(&grid.tiles.get(&c).cloned()) == raw(&half(red, blue)));
}
