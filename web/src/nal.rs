use super::NalFraming;

fn start_code(data: &[u8]) -> Option<usize> {
    let mut i = 0;
    while i + 2 < data.len() {
        match data[i + 2] {
            1 if data[i] == 0 && data[i + 1] == 0 => return Some(i),
            0 | 1 => i += 1,
            _ => i += 3,
        }
    }
    None
}

// Decode-order parsing needs raw boundaries, including padding and empty units.
pub(super) fn annex_b(data: &[u8]) -> impl Iterator<Item = &[u8]> {
    let mut rest = start_code(data).map(|i| &data[i + 3..]);
    std::iter::from_fn(move || {
        let data = rest.take()?;
        let Some(end) = start_code(data) else { return Some(data) };
        rest = Some(&data[end + 3..]);
        Some(&data[..end])
    })
}

pub(super) fn split_annexb_nals(data: &[u8]) -> impl Iterator<Item = &[u8]> {
    annex_b(data).filter_map(|nal| {
        let last = nal.iter().rposition(|&byte| byte != 0)?;
        Some(&nal[..=last])
    })
}

// On truncation the decoder can still inspect the prefix, but muxing must reject it.
pub(super) fn length_prefixed(mut data: &[u8], width: usize) -> impl Iterator<Item = Result<&[u8], &[u8]>> {
    std::iter::from_fn(move || {
        if width == 0 || data.len() <= width {
            return None;
        }
        let (size, payload) = data.split_at(width);
        let len = size.iter().fold(0usize, |n, &b| (n << 8) | usize::from(b));
        if let Some((nal, rest)) = payload.split_at_checked(len) {
            data = rest;
            Some(Ok(nal))
        } else {
            data = &[];
            Some(Err(payload))
        }
    })
}

pub(super) fn iter_framed_nals(data: &[u8], framing: NalFraming) -> impl Iterator<Item = &[u8]> {
    let (annex, prefixed, width) = match framing {
        NalFraming::AnnexB => (data, &[][..], 0),
        NalFraming::LengthPrefixed(width) => (&[][..], data, usize::from(width)),
        NalFraming::RawPassthrough => (&[][..], &[][..], 0),
    };
    split_annexb_nals(annex).chain(length_prefixed(prefixed, width).flatten().filter(|n| !n.is_empty()))
}

pub(super) fn unescape_rbsp_prefix(nal: &[u8], max_out: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(max_out.min(nal.len()));
    let mut zeros = 0usize;
    for &b in nal {
        if out.len() >= max_out {
            break;
        }
        if zeros >= 2 && b == 3 {
            zeros = 0;
            continue;
        }
        out.push(b);
        if b == 0 {
            zeros += 1;
        } else {
            zeros = 0;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn annex_b_preserves_raw_padding_but_muxes_only_payloads() {
        let bytes = [9, 0, 0, 1, 7, 0, 0, 0, 1, 0, 0, 1, 8, 0];
        assert_eq!(annex_b(&bytes).collect::<Vec<_>>(), [&[7, 0][..], &[], &[8, 0]]);
        assert_eq!(split_annexb_nals(&bytes).collect::<Vec<_>>(), [&[7], &[8]]);
    }

    #[test]
    fn truncated_prefix_is_not_muxed_as_a_complete_nal() {
        let bytes = [0, 1, 0x65, 0, 4, 0x41];
        let mut units = length_prefixed(&bytes, 2);
        assert_eq!(units.next(), Some(Ok(&[0x65][..])));
        assert_eq!(units.next(), Some(Err(&[0x41][..])));
        assert_eq!(iter_framed_nals(&bytes, NalFraming::LengthPrefixed(2)).collect::<Vec<_>>(), [&[0x65]]);
    }
}
