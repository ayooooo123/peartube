/// Rpc::from_channels sends one encoded frame per item (u32 length, compact type).
/// IncomingStream::cancel and Drop send CANCEL followed by RESPONSE|DESTROY|ERROR.
/// A v1 worklet must receive only the latter: it aborts the read and replies CLOSE,
/// releasing the pending slot. Sending CANCEL first kills its entire RPC connection.
pub(crate) fn supported(frame: &[u8], supports_cancel: bool) -> bool {
    supports_cancel || frame.get(4) != Some(&(bare_rpc::TYPE_CANCEL as u8))
}

#[cfg(test)]
mod tests {
    use super::supported;
    use bare_rpc::{
        Bytes, Message, Options, RemoteError, Rpc, STREAM_CLOSE, STREAM_DATA, STREAM_DESTROY,
        STREAM_ERROR, STREAM_OPEN, STREAM_RESPONSE, decode_frame, encode_frame,
    };
    use tokio::sync::mpsc::unbounded_channel;

    #[test]
    fn cancellation_keeps_teardown_and_releases_the_only_pending_slot() {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(async {
                let (tx, mut sent) = unbounded_channel();
                let (peer, rx) = unbounded_channel();
                let rpc = Rpc::client_from_channels(
                    tx,
                    rx,
                    Options {
                        max_pending_responses: 1,
                        ..Options::default()
                    },
                );
                for explicit in [true, false] {
                    let stream = rpc.request_stream(1, Bytes::new()).await.unwrap();
                    let request = sent.recv().await.unwrap();
                    assert!(supported(&request, false));
                    let id = decode_frame(request, 1024).unwrap().0.id();
                    peer.send(encode_frame(&Message::Response {
                        id,
                        stream: STREAM_OPEN,
                        error: None,
                        data: None,
                    }))
                    .unwrap();
                    let ack = sent.recv().await.unwrap();
                    assert!(supported(&ack, false));
                    if explicit {
                        stream.cancel(RemoteError::cancelled("reader cancelled"));
                    } else {
                        drop(stream);
                    }
                    let cancel = sent.recv().await.unwrap();
                    let destroy = sent.recv().await.unwrap();
                    assert!(!supported(&cancel, false));
                    assert!(supported(&cancel, true));
                    assert!(supported(&destroy, false) && supported(&destroy, true));
                    let (
                        Message::Cancel {
                            id: cancelled,
                            error,
                        },
                        _,
                    ) = decode_frame(cancel, 1024).unwrap()
                    else {
                        panic!("missing cancellation");
                    };
                    assert_eq!(cancelled, id);
                    assert_eq!(
                        decode_frame(destroy, 1024).unwrap().0,
                        Message::Stream {
                            id,
                            flags: STREAM_RESPONSE | STREAM_DESTROY | STREAM_ERROR,
                            error: Some(error.clone()),
                            data: None,
                        }
                    );
                    assert!(matches!(
                        rpc.request(4, Bytes::new()).await,
                        Err(bare_rpc::RpcError::TooManyPending { .. })
                    ));
                    // A chunk was in flight when the worklet received DESTROY.
                    peer.send(encode_frame(&Message::Stream {
                        id,
                        flags: STREAM_RESPONSE | STREAM_DATA,
                        error: None,
                        data: Some(Bytes::from_static(b"late")),
                    }))
                    .unwrap();
                    peer.send(encode_frame(&Message::Stream {
                        id,
                        flags: STREAM_RESPONSE | STREAM_CLOSE | STREAM_ERROR,
                        error: Some(error),
                        data: None,
                    }))
                    .unwrap();
                    // Its reply proves the reader processed the preceding CLOSE.
                    peer.send(encode_frame(&Message::Request {
                        id: 99,
                        command: 99,
                        stream: 0,
                        data: None,
                    }))
                    .unwrap();
                    let barrier = sent.recv().await.unwrap();
                    assert_eq!(decode_frame(barrier, 1024).unwrap().0.id(), 99);
                }
                let client = rpc.clone();
                let status = tokio::spawn(async move { client.request(4, Bytes::new()).await });
                let mut status = status;
                let frame = tokio::select! {
                    result = &mut status => panic!("status failed before dispatch: {result:?}"),
                    frame = sent.recv() => frame.unwrap(),
                };
                assert!(supported(&frame, false));
                let id = decode_frame(frame, 1024).unwrap().0.id();
                peer.send(encode_frame(&Message::Response {
                    id,
                    stream: 0,
                    error: None,
                    data: Some(Bytes::from_static(b"ready")),
                }))
                .unwrap();
                assert_eq!(status.await.unwrap().unwrap().as_ref(), b"ready");
            });
    }
}
