use oxideav_core::{CodecId, CodecInfo, CodecParameters, CodecTag, Decoder, RuntimeContext};
use std::sync::LazyLock;

fn build_core_context() -> RuntimeContext {
    let mut ctx = RuntimeContext::new();
    subs_text::register(&mut ctx);
    for register in [
        codec_mlp::register_codecs,
        codec_dca::register_codecs,
        subs_text::register_codecs,
        subs_bitmap::register_codecs,
        codec_lpcm::register_codecs,
    ] {
        register(&mut ctx.codecs);
    }
    for register in [
        oxideav_mkv::__oxideav_entry,
        oxideav_mp4::__oxideav_entry,
        oxideav_mpegts::__oxideav_entry,
        oxideav_aac::__oxideav_entry,
        oxideav_ac3::__oxideav_entry,
        oxideav_flac::__oxideav_entry,
        oxideav_mp3::__oxideav_entry,
        oxideav_opus::__oxideav_entry,
    ] {
        register(&mut ctx);
    }
    for register in [
        codec_mlp::register_containers,
        codec_dca::register_containers,
        subs_text::register_containers,
        subs_bitmap::register_containers,
    ] {
        register(&mut ctx.containers);
    }
    // Lightweight tag-only video codec entries (no software decoder code pulled in) so container
    // demuxers resolve FourCC / MP4 / Matroska video tags identically in both `lite` and `full` tiers.
    ctx.codecs.register(CodecInfo::new(CodecId::new("h264")).tags([
        CodecTag::fourcc(b"H264"),
        CodecTag::fourcc(b"h264"),
        CodecTag::fourcc(b"AVC1"),
        CodecTag::fourcc(b"avc1"),
        CodecTag::fourcc(b"avc3"),
        CodecTag::fourcc(b"X264"),
        CodecTag::fourcc(b"x264"),
        CodecTag::matroska("V_MPEG4/ISO/AVC"),
    ]));
    ctx.codecs.register(CodecInfo::new(CodecId::new("h265")).tags([
        CodecTag::fourcc(b"hvc1"),
        CodecTag::fourcc(b"hev1"),
        CodecTag::fourcc(b"HEVC"),
        CodecTag::mp4_object_type(0x23),
        CodecTag::matroska("V_MPEGH/ISO/HEVC"),
    ]));
    ctx.codecs.register(CodecInfo::new(CodecId::new("av1")).tags([
        CodecTag::fourcc(b"AV01"),
        CodecTag::fourcc(b"av01"),
        CodecTag::matroska("V_AV1"),
    ]));
    ctx.codecs.register(CodecInfo::new(CodecId::new("vp9")).tags([
        CodecTag::fourcc(b"VP90"),
        CodecTag::fourcc(b"VP09"),
        CodecTag::fourcc(b"vp09"),
        CodecTag::matroska("V_VP9"),
    ]));
    ctx.codecs.register(CodecInfo::new(CodecId::new("vp8")).tags([
        CodecTag::fourcc(b"VP80"),
        CodecTag::fourcc(b"vp08"),
        CodecTag::matroska("V_VP8"),
    ]));
    ctx.codecs.register(CodecInfo::new(CodecId::new("mpeg4")).tags([
        CodecTag::fourcc(b"FMP4"),
        CodecTag::fourcc(b"XVID"),
        CodecTag::fourcc(b"xvid"),
        CodecTag::fourcc(b"DIVX"),
        CodecTag::fourcc(b"DX50"),
        CodecTag::fourcc(b"MP4V"),
        CodecTag::fourcc(b"mp4v"),
        CodecTag::fourcc(b"3IV2"),
        CodecTag::matroska("V_MPEG4/ISO/ASP"),
        CodecTag::matroska("V_MPEG4/ISO/SP"),
    ]));
    ctx.codecs.register(CodecInfo::new(CodecId::new("mpeg2video")).tags([
        CodecTag::fourcc(b"mpg2"),
        CodecTag::fourcc(b"MPG2"),
        CodecTag::matroska("V_MPEG2"),
    ]));
    ctx.codecs.register(CodecInfo::new(CodecId::new("vc1")).tags([
        CodecTag::fourcc(b"WVC1"),
        CodecTag::fourcc(b"WMVA"),
    ]));
    ctx.codecs.register(CodecInfo::new(CodecId::new("wmv3")).tags([
        CodecTag::fourcc(b"WMV3"),
    ]));
    #[cfg(feature = "video-h264")]
    oxideav_h264::__oxideav_entry(&mut ctx);
    #[cfg(feature = "video-h265")]
    oxideav_h265::__oxideav_entry(&mut ctx);
    #[cfg(feature = "video-vp9")]
    {
        oxideav_vp8::__oxideav_entry(&mut ctx);
        oxideav_vp9::__oxideav_entry(&mut ctx);
    }
    #[cfg(feature = "video-av1")]
    oxideav_av1::__oxideav_entry(&mut ctx);
    ctx
}

pub(super) static CORE_REGISTRY: LazyLock<RuntimeContext> = LazyLock::new(build_core_context);

#[cfg(feature = "full")]
pub(super) static FULL_REGISTRY: LazyLock<RuntimeContext> = LazyLock::new(codecs::context);

pub(crate) fn open_decoder(params: &CodecParameters) -> Option<Box<dyn Decoder>> {
    if let Ok(dec) = CORE_REGISTRY.codecs.first_decoder(params) {
        return Some(dec);
    }
    #[cfg(feature = "full")]
    {
        return FULL_REGISTRY.codecs.first_decoder(params).ok();
    }
    #[cfg(not(feature = "full"))]
    {
        None
    }
}

pub(crate) fn fast_probe_container(buf: &[u8]) -> Option<&'static str> {
    if buf.len() >= 4 && buf[0..4] == [0x1A, 0x45, 0xDF, 0xA3] {
        let head = &buf[..buf.len().min(64)];
        if head.windows(4).any(|w| w == b"webm") {
            return Some("webm");
        }
        return Some("matroska");
    }
    if buf.len() >= 12 && &buf[4..8] == b"ftyp" {
        if &buf[8..12] == b"qt  " {
            return Some("mov");
        }
        return Some("mp4");
    }
    if buf.len() >= 12 && &buf[0..4] == b"RIFF" {
        if &buf[8..12] == b"AVI " {
            return Some("avi");
        }
        if &buf[8..12] == b"WAVE" {
            return Some("wav");
        }
    }
    if buf.len() >= 4 && &buf[0..4] == b"OggS" {
        return Some("ogg");
    }
    if buf.len() >= 4 && &buf[0..3] == b"FLV" && buf[3] == 1 {
        return Some("flv");
    }
    if buf.len() >= 4 && &buf[0..4] == b"fLaC" {
        return Some("flac");
    }
    if buf.len() >= 564 && buf[0] == 0x47 && buf[188] == 0x47 && buf[376] == 0x47 {
        return Some("mpegts");
    }
    if buf.len() >= 576 && buf[4] == 0x47 && buf[196] == 0x47 && buf[388] == 0x47 {
        return Some("mpegts");
    }
    None
}
