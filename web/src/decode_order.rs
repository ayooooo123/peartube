//! Repair decode-stamped H.264/HEVC packets only when picture order contradicts container timestamps.

mod bitstream;

use bitstream::{load_h264_extradata, load_hevc_extradata, parse_h264_packet, parse_hevc_packet};
use std::collections::{HashMap, VecDeque};

use oxideav_core::{
    AttachedPicture, Attachment, Chapter, Demuxer, Error, MediaType, Packet, PacketMetadata,
    Result, StreamInfo,
};

// Bound memory per stream even when the bitstream never yields a usable picture.
const VIDEO_MAX_BYTES: usize = 64 * 1024 * 1024;

fn packet_charge(packet: &Packet, metadata: &PacketMetadata) -> usize {
    let side_bytes = metadata.webvtt.as_ref().map_or(0, |m| {
        std::mem::size_of_val(m.as_ref()) + m.identifier.capacity() + m.settings.capacity()
    });
    std::mem::size_of::<(usize, Packet, PacketMetadata)>() + packet.data.capacity() + side_bytes
}

pub(crate) fn wrap(inner: Box<dyn Demuxer>) -> Box<DecodeOrderDemuxer> {
    let mut streams = Vec::new();
    for s in inner.streams() {
        if s.params.media_type == MediaType::Video {
            let codec_kind = match s.params.codec_id.as_str() {
                "h264" => Some(CodecKind::H264),
                "hevc" | "h265" => Some(CodecKind::Hevc),
                _ => None,
            };
            if let Some(codec) = codec_kind {
                let framing = match codec {
                    CodecKind::H264 => bitstream::h264_framing(&s.params.extradata),
                    CodecKind::Hevc => bitstream::hevc_framing(&s.params.extradata),
                };

                let mut hevc_sps = HashMap::new();
                let mut hevc_pps = HashMap::new();
                let mut h264_sps = HashMap::new();
                let mut h264_pps = HashMap::new();

                match codec {
                    CodecKind::Hevc => {
                        load_hevc_extradata(&s.params.extradata, &mut hevc_sps, &mut hevc_pps);
                    }
                    CodecKind::H264 => {
                        load_h264_extradata(&s.params.extradata, &mut h264_sps, &mut h264_pps);
                    }
                }

                let state = StreamState {
                    codec,
                    framing,
                    reorder: Reorder::new(),
                    next_packet_id: 0,
                    hevc_sps,
                    hevc_pps,
                    h264_sps,
                    h264_pps,
                    held_packets: VecDeque::new(),
                    first_pic_since_reset: true,
                    hevc_poc_state: oxideav_h265::poc::PocState::new(),
                    h264_poc_state: oxideav_h264::poc::PocState::default(),
                };
                if let Some((_, existing)) = streams.iter_mut().find(|(i, _)| *i == s.index) {
                    *existing = state;
                } else {
                    streams.push((s.index, state));
                }
            }
        }
    }

    Box::new(DecodeOrderDemuxer {
        inner,
        streams,
        ready_queue: VecDeque::new(),
        raw_replay: VecDeque::new(),
        last_metadata: PacketMetadata::default(),
        eof: false,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CodecKind {
    H264,
    Hevc,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Undecided,
    Repair,
    Trust,
}

#[derive(Debug, PartialEq, Eq)]
struct Release {
    packet_id: usize,
    repaired_pts: Option<i64>,
}

enum InputPacket {
    Picture {
        poc: i32,
        is_new_poc_period: bool,
        reorder_n: usize,
        container_stamp: i64,
        duration: Option<i64>,
        bytes: usize,
    },
    NonPicture {
        bytes: usize,
    },
}

struct WaitingPic {
    poc: i32,
    packet_id: usize,
}

struct ReorderHeldPic {
    id: usize,
    is_picture: bool,
    display_index: Option<usize>,
    bytes: usize,
}

struct Reorder {
    mode: Mode,
    shift_d: usize,
    max_poc_in_period: Option<(i32, i64)>,
    waiting: Vec<WaitingPic>,
    held_pictures: VecDeque<ReorderHeldPic>,
    slots: VecDeque<i64>,
    slots_base: usize,
    last_slot_step: Option<i64>,
    last_packet_duration: Option<i64>,
    display_count: usize,
    held_bytes: usize,
}

impl Reorder {
    fn new() -> Self {
        Self {
            mode: Mode::Undecided,
            shift_d: 0,
            max_poc_in_period: None,
            waiting: Vec::new(),
            held_pictures: VecDeque::new(),
            slots: VecDeque::new(),
            slots_base: 0,
            last_slot_step: None,
            last_packet_duration: None,
            display_count: 0,
            held_bytes: 0,
        }
    }

    fn reset_for_seek(&mut self) {
        self.waiting.clear();
        self.held_pictures.clear();
        self.slots.clear();
        self.slots_base = 0;
        self.last_slot_step = None;
        self.last_packet_duration = None;
        self.display_count = 0;
        self.max_poc_in_period = None;
        self.held_bytes = 0;
        // mode and shift_d survive seek
    }

    fn become_trust(&mut self, releases: &mut Vec<Release>) {
        self.mode = Mode::Trust;
        self.held_bytes = 0;
        for held in self.held_pictures.drain(..) {
            releases.push(Release {
                packet_id: held.id,
                repaired_pts: None,
            });
        }
        self.waiting.clear();
        self.slots.clear();
    }

    fn push(&mut self, packet_id: usize, input: InputPacket, releases: &mut Vec<Release>) {
        if self.mode == Mode::Trust {
            releases.push(Release {
                packet_id,
                repaired_pts: None,
            });
            return;
        }

        let (is_picture, bytes) = match &input {
            InputPacket::Picture { bytes, .. } => (true, *bytes),
            InputPacket::NonPicture { bytes } => (false, *bytes),
        };
        self.held_bytes += bytes;
        self.held_pictures.push_back(ReorderHeldPic {
            id: packet_id,
            is_picture,
            display_index: None,
            bytes,
        });

        match input {
            InputPacket::Picture {
                poc,
                is_new_poc_period,
                reorder_n,
                container_stamp,
                duration,
                ..
            } => {
                // POC values are comparable only within a single period.
                if self.mode == Mode::Undecided {
                    self.shift_d = reorder_n;
                    if !is_new_poc_period {
                        if let Some((max_poc, max_stamp)) = self.max_poc_in_period {
                            if poc < max_poc {
                                if container_stamp > max_stamp {
                                    self.mode = Mode::Repair;
                                    self.shift_d = reorder_n;
                                } else if container_stamp < max_stamp {
                                    self.become_trust(releases);
                                    return;
                                }
                            }
                        }
                    }
                } else if self.mode == Mode::Repair {
                    // Contradiction fallback: if a stream decided Repair later shows a
                    // picture whose container stamp decreases when its POC decreases,
                    // the stamps contradict decode order (a presentation-stamped stream
                    // falsely flipped to Repair by a corrupt stamp). Recover by switching
                    // to Trust: held packets leave with original stamps, later ones pass through.
                    if !is_new_poc_period {
                        if let Some((max_poc, max_stamp)) = self.max_poc_in_period {
                            if poc < max_poc && container_stamp < max_stamp {
                                self.become_trust(releases);
                                return;
                            }
                        }
                    }
                }

                if is_new_poc_period {
                    self.max_poc_in_period = Some((poc, container_stamp));
                } else {
                    match self.max_poc_in_period {
                        Some((max_poc, _)) if poc > max_poc => {
                            self.max_poc_in_period = Some((poc, container_stamp));
                        }
                        None => {
                            self.max_poc_in_period = Some((poc, container_stamp));
                        }
                        _ => {}
                    }
                }

                if is_new_poc_period {
                    self.waiting.sort_by_key(|p| p.poc);
                    for p in self.waiting.drain(..) {
                        let k = self.display_count;
                        self.display_count += 1;
                        if let Some(held) = self.held_pictures.iter_mut().find(|h| h.id == p.packet_id) {
                            held.display_index = Some(k);
                        }
                    }
                }

                self.waiting.push(WaitingPic {
                    poc,
                    packet_id,
                });

                while self.waiting.len() > reorder_n {
                    let min_idx = self
                        .waiting
                        .iter()
                        .enumerate()
                        .min_by_key(|(_, p)| p.poc)
                        .map(|(i, _)| i)
                        .unwrap();
                    let p = self.waiting.remove(min_idx);
                    let k = self.display_count;
                    self.display_count += 1;
                    if let Some(held) = self.held_pictures.iter_mut().find(|h| h.id == p.packet_id) {
                        held.display_index = Some(k);
                    }
                }

                if let Some(prev) = self.slots.back() {
                    self.last_slot_step = Some(container_stamp.wrapping_sub(*prev));
                }
                self.slots.push_back(container_stamp);
                if let Some(dur) = duration {
                    self.last_packet_duration = Some(dur);
                }
            }
            InputPacket::NonPicture { .. } => {}
        }

        if self.held_pictures.len() > 64 || self.held_bytes > VIDEO_MAX_BYTES {
            self.become_trust(releases);
            return;
        }

        self.try_release(releases);
    }

    /// Releases packets in decode order as their display slots become known.
    ///
    /// Pictures released while Undecided keep their container stamps: a
    /// decode-order stream whose first reordered picture comes late (N = 1,
    /// or a P-only opening GOP) plays its first pictures up to N frames early
    /// and jumps N frames when Repair is decided. That is accepted: holding
    /// until a decision would delay every non-reordering stream's first picture
    /// by up to the 64-packet cap.
    fn try_release(&mut self, releases: &mut Vec<Release>) {
        while let Some(front) = self.held_pictures.front() {
            if !front.is_picture {
                let held = self.held_pictures.pop_front().unwrap();
                self.held_bytes = self.held_bytes.saturating_sub(held.bytes);
                releases.push(Release {
                    packet_id: held.id,
                    repaired_pts: None,
                });
            } else {
                let k = match front.display_index {
                    Some(k) => k,
                    None => break,
                };
                let d = self.shift_d;
                let target_slot = k + d;
                if target_slot < self.slots_base || target_slot >= self.slots_base + self.slots.len() {
                    break;
                }
                let slot_val = self.slots[target_slot - self.slots_base];
                let held = self.held_pictures.pop_front().unwrap();
                self.held_bytes = self.held_bytes.saturating_sub(held.bytes);
                let repaired = if self.mode == Mode::Repair {
                    Some(slot_val)
                } else {
                    None
                };
                releases.push(Release {
                    packet_id: held.id,
                    repaired_pts: repaired,
                });
            }
        }
        self.prune_slots();
    }

    fn prune_slots(&mut self) {
        let min_needed_k = self
            .held_pictures
            .iter()
            .filter(|h| h.is_picture)
            .map(|h| h.display_index.unwrap_or(self.display_count))
            .min()
            .unwrap_or(self.display_count);
        let min_needed_slot = min_needed_k;
        while self.slots_base < min_needed_slot && self.slots.len() > 2 {
            self.slots.pop_front();
            self.slots_base += 1;
        }
    }

    fn handle_eof(&mut self, releases: &mut Vec<Release>) {
        if self.mode == Mode::Trust {
            return;
        }

        self.waiting.sort_by_key(|p| p.poc);
        for p in self.waiting.drain(..) {
            let k = self.display_count;
            self.display_count += 1;
            if let Some(held) = self.held_pictures.iter_mut().find(|h| h.id == p.packet_id) {
                held.display_index = Some(k);
            }
        }

        let max_k_plus_d = self
            .held_pictures
            .iter()
            .filter(|h| h.is_picture)
            .filter_map(|h| h.display_index.map(|k| k + self.shift_d))
            .max();

        if let Some(max_needed) = max_k_plus_d {
            let current_max_slot = self.slots_base + self.slots.len();
            if max_needed >= current_max_slot {
                let step = self.last_slot_step.unwrap_or_else(|| {
                    self.last_packet_duration.unwrap_or(0)
                });
                while self.slots_base + self.slots.len() <= max_needed {
                    let next = self.slots.back().copied().unwrap_or(0).saturating_add(step);
                    self.slots.push_back(next);
                }
            }
        }

        while let Some(held) = self.held_pictures.pop_front() {
            self.held_bytes = self.held_bytes.saturating_sub(held.bytes);
            let repaired = if held.is_picture && self.mode == Mode::Repair {
                if let Some(k) = held.display_index {
                    let target_slot = k + self.shift_d;
                    if target_slot >= self.slots_base
                        && target_slot < self.slots_base + self.slots.len()
                    {
                        Some(self.slots[target_slot - self.slots_base])
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            };
            releases.push(Release {
                packet_id: held.id,
                repaired_pts: repaired,
            });
        }
        self.slots.clear();
    }
}

struct StreamState {
    codec: CodecKind,
    framing: bitstream::Framing,
    reorder: Reorder,
    next_packet_id: usize,

    hevc_sps: HashMap<u8, oxideav_h265::sps::SeqParameterSet>,
    hevc_pps: HashMap<u8, oxideav_h265::pps::PicParameterSet>,
    h264_sps: HashMap<u32, oxideav_h264::sps::Sps>,
    h264_pps: HashMap<u32, oxideav_h264::pps::Pps>,

    held_packets: VecDeque<(usize, Packet, PacketMetadata)>,

    first_pic_since_reset: bool,
    hevc_poc_state: oxideav_h265::poc::PocState,
    h264_poc_state: oxideav_h264::poc::PocState,
}

impl StreamState {
    fn reset_for_seek(&mut self) {
        self.reorder.reset_for_seek();
        self.held_packets.clear();
        self.first_pic_since_reset = true;
        self.hevc_poc_state = oxideav_h265::poc::PocState::new();
        self.h264_poc_state = oxideav_h264::poc::PocState::default();
    }

    fn process_packet(
        &mut self,
        packet: Packet,
        metadata: PacketMetadata,
        ready_queue: &mut VecDeque<(Packet, PacketMetadata)>,
    ) {
        if self.reorder.mode == Mode::Trust {
            ready_queue.push_back((packet, metadata));
            return;
        }

        let packet_id = self.next_packet_id;
        self.next_packet_id += 1;

        let parse_result = match self.codec {
            CodecKind::Hevc => parse_hevc_packet(
                &packet.data,
                self.framing,
                &mut self.hevc_sps,
                &mut self.hevc_pps,
                &mut self.hevc_poc_state,
                &mut self.first_pic_since_reset,
            ),
            CodecKind::H264 => parse_h264_packet(
                &packet.data,
                self.framing,
                &mut self.h264_sps,
                &mut self.h264_pps,
                &mut self.h264_poc_state,
            ),
        };

        let slice_info = match parse_result {
            Ok(info) => info,
            Err(()) => {
                let mut releases = Vec::new();
                self.reorder.become_trust(&mut releases);
                self.dispatch_releases(&releases, ready_queue);
                ready_queue.push_back((packet, metadata));
                return;
            }
        };

        let charge = packet_charge(&packet, &metadata);
        let input = match slice_info {
            Some(info) => {
                let container_stamp = match packet.pts.or(packet.dts) {
                    Some(s) => s,
                    None => {
                        let mut releases = Vec::new();
                        self.reorder.become_trust(&mut releases);
                        self.dispatch_releases(&releases, ready_queue);
                        ready_queue.push_back((packet, metadata));
                        return;
                    }
                };
                InputPacket::Picture {
                    poc: info.poc,
                    is_new_poc_period: info.is_new_poc_period,
                    reorder_n: info.reorder_n,
                    container_stamp,
                    duration: packet.duration,
                    bytes: charge,
                }
            }
            None => InputPacket::NonPicture { bytes: charge },
        };

        self.held_packets.push_back((packet_id, packet, metadata));

        let mut releases = Vec::new();
        self.reorder.push(packet_id, input, &mut releases);
        self.dispatch_releases(&releases, ready_queue);
    }

    fn dispatch_releases(
        &mut self,
        releases: &[Release],
        ready_queue: &mut VecDeque<(Packet, PacketMetadata)>,
    ) {
        for rel in releases {
            if let Some((id, mut pkt, meta)) = self.held_packets.pop_front() {
                debug_assert_eq!(id, rel.packet_id);
                if let Some(new_pts) = rel.repaired_pts {
                    pkt.pts = Some(new_pts);
                }
                ready_queue.push_back((pkt, meta));
            }
        }
    }

    fn handle_eof(&mut self, ready_queue: &mut VecDeque<(Packet, PacketMetadata)>) {
        let mut releases = Vec::new();
        self.reorder.handle_eof(&mut releases);
        self.dispatch_releases(&releases, ready_queue);
    }
}

pub(crate) struct DecodeOrderDemuxer {
    inner: Box<dyn Demuxer>,
    streams: Vec<(u32, StreamState)>,
    ready_queue: VecDeque<(Packet, PacketMetadata)>,
    raw_replay: VecDeque<(Packet, PacketMetadata)>,
    last_metadata: PacketMetadata,
    eof: bool,
}

impl DecodeOrderDemuxer {
    pub(crate) fn peek_raw_first_keyframe(&mut self, video_idx: u32, max_packets: usize) -> Option<&[u8]> {
        for _ in 0..max_packets {
            let Ok(pkt) = self.inner.next_packet() else {
                break;
            };
            let meta = self.inner.packet_metadata();
            let is_vkf = pkt.stream_index == video_idx && pkt.flags.keyframe;
            self.raw_replay.push_back((pkt, meta));
            if is_vkf {
                return self.raw_replay.back().map(|(p, _)| p.data.as_slice());
            }
        }
        None
    }
    // Preserve a Trust decision when the seek index replaces the demuxer.
    pub(crate) fn copy_trust_from(&mut self, other: &Self) {
        for (idx, src) in &other.streams {
            if src.reorder.mode == Mode::Trust
                && let Some((_, dst)) = self.streams.iter_mut().find(|(i, _)| i == idx)
            {
                let mut releases = Vec::new();
                dst.reorder.become_trust(&mut releases);
                dst.dispatch_releases(&releases, &mut self.ready_queue);
            }
        }
    }

    // SPS reorder depth determines how much lookahead the first segment needs.
    pub(crate) fn reorder_depth(&self, stream_index: u32) -> usize {
        let Some((_, st)) = self.streams.iter().find(|(i, _)| *i == stream_index) else {
            return 0;
        };
        match st.codec {
            CodecKind::Hevc => st
                .hevc_sps
                .values()
                .filter_map(|sps| {
                    let idx = sps.max_sub_layers_minus1 as usize;
                    sps.sub_layer_ordering_info
                        .get(idx)
                        .map(|info| info.max_num_reorder_pics as usize)
                })
                .max()
                .unwrap_or(0),
            CodecKind::H264 => st
                .h264_sps
                .values()
                .filter_map(|sps| {
                    sps.vui
                        .as_ref()
                        .and_then(|v| v.bitstream_restriction.as_ref())
                        .map(|b| b.max_num_reorder_frames as usize)
                })
                .max()
                .unwrap_or(0),
        }
    }
}

impl Demuxer for DecodeOrderDemuxer {
    fn format_name(&self) -> &str {
        self.inner.format_name()
    }

    fn streams(&self) -> &[StreamInfo] {
        self.inner.streams()
    }

    fn next_packet(&mut self) -> Result<Packet> {
        loop {
            if let Some((packet, metadata)) = self.ready_queue.pop_front() {
                self.last_metadata = metadata;
                return Ok(packet);
            }

            if self.eof {
                return Err(Error::Eof);
            }

            let next = if let Some((packet, metadata)) = self.raw_replay.pop_front() {
                Ok((packet, metadata))
            } else {
                self.inner.next_packet().map(|p| (p, self.inner.packet_metadata()))
            };
            match next {
                Ok((packet, metadata)) => {
                    if let Some((_, stream_state)) =
                        self.streams.iter_mut().find(|(i, _)| *i == packet.stream_index)
                    {
                        stream_state.process_packet(packet, metadata, &mut self.ready_queue);
                    } else {
                        self.last_metadata = metadata;
                        return Ok(packet);
                    }
                }
                Err(Error::Eof) => {
                    self.eof = true;
                    for (_, stream) in &mut self.streams {
                        stream.handle_eof(&mut self.ready_queue);
                    }
                }
                Err(err) => return Err(err),
            }
        }
    }

    fn packet_metadata(&self) -> PacketMetadata {
        self.last_metadata.clone()
    }

    fn set_active_streams(&mut self, indices: &[u32]) {
        for (idx, stream) in &mut self.streams {
            if !indices.contains(idx) {
                stream.reset_for_seek();
            }
        }
        self.inner.set_active_streams(indices);
    }

    fn seek_to(&mut self, stream_index: u32, pts: i64) -> Result<i64> {
        self.ready_queue.clear();
        self.raw_replay.clear();
        self.last_metadata = PacketMetadata::default();
        self.eof = false;
        for (_, stream) in &mut self.streams {
            stream.reset_for_seek();
        }
        self.inner.seek_to(stream_index, pts)
    }

    fn metadata(&self) -> &[(String, String)] {
        self.inner.metadata()
    }

    fn duration_micros(&self) -> Option<i64> {
        self.inner.duration_micros()
    }

    fn attached_pictures(&self) -> &[AttachedPicture] {
        self.inner.attached_pictures()
    }

    fn chapters(&self) -> &[Chapter] {
        self.inner.chapters()
    }

    fn attachments(&self) -> &[Attachment] {
        self.inner.attachments()
    }
}

#[cfg(test)]
mod tests;
