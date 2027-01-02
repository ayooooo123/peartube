use super::*;

#[test]
fn presentation_order_not_switched_on_idr_without_reordering() {
    let mut reorder = Reorder::new();
    let mut releases = Vec::new();

    reorder.push(
        0,
        InputPacket::Picture {
            poc: 0,
            is_new_poc_period: true,
            reorder_n: 2,
            container_stamp: 0,
            duration: Some(10),
            bytes: 100,
        },
        &mut releases,
    );
    reorder.push(
        1,
        InputPacket::Picture {
            poc: 1,
            is_new_poc_period: false,
            reorder_n: 2,
            container_stamp: 10,
            duration: Some(10),
            bytes: 100,
        },
        &mut releases,
    );
    reorder.push(
        2,
        InputPacket::Picture {
            poc: 2,
            is_new_poc_period: false,
            reorder_n: 2,
            container_stamp: 20,
            duration: Some(10),
            bytes: 100,
        },
        &mut releases,
    );

    reorder.push(
        3,
        InputPacket::Picture {
            poc: 0,
            is_new_poc_period: true,
            reorder_n: 2,
            container_stamp: 30,
            duration: Some(10),
            bytes: 100,
        },
        &mut releases,
    );

    reorder.push(
        4,
        InputPacket::Picture {
            poc: 2,
            is_new_poc_period: false,
            reorder_n: 2,
            container_stamp: 50,
            duration: Some(10),
            bytes: 100,
        },
        &mut releases,
    );
    reorder.push(
        5,
        InputPacket::Picture {
            poc: 1,
            is_new_poc_period: false,
            reorder_n: 2,
            container_stamp: 40,
            duration: Some(10),
            bytes: 100,
        },
        &mut releases,
    );

    reorder.handle_eof(&mut releases);

    assert_eq!(reorder.mode, Mode::Trust);
    for rel in &releases {
        assert_eq!(
            rel.repaired_pts, None,
            "packet {} must not have its PTS rewritten",
            rel.packet_id
        );
    }
}

#[test]
fn decode_order_stamps_repaired_and_extrapolated_at_eof() {
    let mut reorder = Reorder::new();
    let mut releases = Vec::new();

    reorder.push(
        0,
        InputPacket::Picture {
            poc: 0,
            is_new_poc_period: true,
            reorder_n: 2,
            container_stamp: 0,
            duration: Some(10),
            bytes: 100,
        },
        &mut releases,
    );
    reorder.push(
        1,
        InputPacket::Picture {
            poc: 2,
            is_new_poc_period: false,
            reorder_n: 2,
            container_stamp: 10,
            duration: Some(10),
            bytes: 100,
        },
        &mut releases,
    );
    reorder.push(
        2,
        InputPacket::Picture {
            poc: 1,
            is_new_poc_period: false,
            reorder_n: 2,
            container_stamp: 20,
            duration: Some(10),
            bytes: 100,
        },
        &mut releases,
    );
    reorder.push(
        3,
        InputPacket::Picture {
            poc: 4,
            is_new_poc_period: false,
            reorder_n: 2,
            container_stamp: 30,
            duration: Some(10),
            bytes: 100,
        },
        &mut releases,
    );
    reorder.push(
        4,
        InputPacket::Picture {
            poc: 3,
            is_new_poc_period: false,
            reorder_n: 2,
            container_stamp: 40,
            duration: Some(10),
            bytes: 100,
        },
        &mut releases,
    );

    reorder.handle_eof(&mut releases);

    assert_eq!(reorder.mode, Mode::Repair);
    assert_eq!(releases.len(), 5);
    for (i, rel) in releases.iter().enumerate() {
        assert_eq!(rel.packet_id, i);
    }

    assert_eq!(releases[0].repaired_pts, Some(20));
    assert_eq!(releases[1].repaired_pts, Some(40));
    assert_eq!(releases[2].repaired_pts, Some(30));
    assert_eq!(releases[3].repaired_pts, Some(60));
    assert_eq!(releases[4].repaired_pts, Some(50));
}

#[test]
fn seek_reset_clears_max_poc_so_non_idr_landing_does_not_flip_to_repair() {
    let mut reorder = Reorder::new();
    let mut releases = Vec::new();

    for i in 0..=10 {
        reorder.push(
            i as usize,
            InputPacket::Picture {
                poc: i,
                is_new_poc_period: i == 0,
                reorder_n: 2,
                container_stamp: (i * 10) as i64,
                duration: Some(10),
                bytes: 100,
            },
            &mut releases,
        );
    }
    assert_eq!(reorder.mode, Mode::Undecided);

    reorder.reset_for_seek();
    releases.clear();

    for i in 4..=8 {
        reorder.push(
            100 + i as usize,
            InputPacket::Picture {
                poc: i,
                is_new_poc_period: false,
                reorder_n: 2,
                container_stamp: (200 + (i - 4) * 10) as i64,
                duration: Some(10),
                bytes: 100,
            },
            &mut releases,
        );
    }

    reorder.handle_eof(&mut releases);

    assert_ne!(reorder.mode, Mode::Repair, "seek reset must not allow pre-seek POC to trigger Repair");
    for rel in &releases {
        assert_eq!(
            rel.repaired_pts, None,
            "packet {} must not carry a repaired pts",
            rel.packet_id
        );
    }
}

#[test]
fn presentation_order_recovers_to_trust_on_contradictory_smaller_stamp() {
    let mut reorder = Reorder::new();
    let mut releases = Vec::new();

    reorder.push(
        0,
        InputPacket::Picture {
            poc: 0,
            is_new_poc_period: true,
            reorder_n: 2,
            container_stamp: 0,
            duration: Some(10),
            bytes: 100,
        },
        &mut releases,
    );
    reorder.push(
        1,
        InputPacket::Picture {
            poc: 4,
            is_new_poc_period: false,
            reorder_n: 2,
            container_stamp: 40,
            duration: Some(10),
            bytes: 100,
        },
        &mut releases,
    );
    reorder.push(
        2,
        InputPacket::Picture {
            poc: 2,
            is_new_poc_period: false,
            reorder_n: 2,
            container_stamp: 50,
            duration: Some(10),
            bytes: 100,
        },
        &mut releases,
    );
    assert_eq!(reorder.mode, Mode::Repair);

    reorder.push(
        3,
        InputPacket::Picture {
            poc: 6,
            is_new_poc_period: false,
            reorder_n: 2,
            container_stamp: 60,
            duration: Some(10),
            bytes: 100,
        },
        &mut releases,
    );
    reorder.push(
        4,
        InputPacket::Picture {
            poc: 5,
            is_new_poc_period: false,
            reorder_n: 2,
            container_stamp: 45,
            duration: Some(10),
            bytes: 100,
        },
        &mut releases,
    );

    reorder.handle_eof(&mut releases);

    assert_eq!(reorder.mode, Mode::Trust);
    for rel in releases.iter().filter(|r| r.packet_id >= 2) {
        assert_eq!(
            rel.repaired_pts, None,
            "packet {} after contradiction fallback must not have repaired pts",
            rel.packet_id
        );
    }
}

#[test]
fn held_bytes_budget_exceeded_flips_to_trust_and_flushes_all() {
    let mut reorder = Reorder::new();
    let mut releases = Vec::new();

    let large_bytes = super::VIDEO_MAX_BYTES / 4 + 1;
    for i in 0..4 {
        reorder.push(
            i,
            InputPacket::Picture {
                poc: (i * 2) as i32,
                is_new_poc_period: i == 0,
                reorder_n: 4,
                container_stamp: (i * 10) as i64,
                duration: Some(10),
                bytes: large_bytes,
            },
            &mut releases,
        );
    }

    assert_eq!(reorder.mode, Mode::Trust, "exceeding held byte budget must switch mode to Trust");
    assert_eq!(reorder.held_pictures.len(), 0, "nothing must remain held after budget breach");
    assert_eq!(releases.len(), 4, "all held pictures must be released");
    for (i, rel) in releases.iter().enumerate() {
        assert_eq!(rel.packet_id, i, "releases must be in decode order");
        assert_eq!(rel.repaired_pts, None, "releases after Trust must have no repaired pts");
    }
}
