//! Headless audio over one binary pipe: no audio device is opened.
//!
//! The host (a phone, for example) connects the microphone and speaker through a
//! loopback TCP socket. Every frame is `[type: u8][generation: u64 LE][len: u32 LE]`
//! followed by `len` payload bytes. Audio is 24 kHz mono little-endian signed 16-bit PCM.
//!
//! Host to engine: `PCM_IN` (microphone audio) and `CLEAR_IN` (the host dropped audio).
//! Engine to host: `PCM_OUT`, `FLUSH_OUT` and `END_OUT`, tagged with the engine's flush
//! generation so the host can discard anything older than the latest `FLUSH_OUT`.
//!
//! Output is paced against a playback clock so the host never holds much more than
//! [`OUTPUT_LEAD_MS`] of audio. Barge-in therefore silences the speaker almost at once,
//! and `played_ms` stays close to what the user actually heard.

use crate::{CaptureEvent, PlaybackProgress, StreamResampler};
use anyhow::{anyhow, Result};
use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

pub const HEADLESS_SAMPLE_RATE: u32 = 24_000;
pub const CAPTURE_TARGET_RATE: u32 = 16_000;
pub const CAPTURE_BLOCK_FRAMES: usize = 128;
pub const MAX_AUDIO_FRAME_BYTES: usize = 1_048_576;
pub const FRAME_HEADER_BYTES: usize = 13;

pub const PCM_IN: u8 = 0x01;
pub const CLEAR_IN: u8 = 0x02;
pub const PCM_OUT: u8 = 0x11;
pub const FLUSH_OUT: u8 = 0x12;
pub const END_OUT: u8 = 0x13;

/// How far ahead of the playback clock audio may be written to the pipe.
pub const OUTPUT_LEAD_MS: u64 = 250;
/// 40 ms of audio per output frame.
const OUT_CHUNK_SAMPLES: usize = 960;
/// Same 30 second bound as the device queue.
const MAX_QUEUED_SAMPLES: usize = HEADLESS_SAMPLE_RATE as usize * 30;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

pub fn encode_frame(kind: u8, generation: u64, payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(FRAME_HEADER_BYTES + payload.len());
    frame.push(kind);
    frame.extend_from_slice(&generation.to_le_bytes());
    frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    frame.extend_from_slice(payload);
    frame
}

/// Reads one frame into `payload`. `Ok(None)` is a clean end of stream between frames.
pub fn read_frame<R: Read>(reader: &mut R, payload: &mut Vec<u8>) -> Result<Option<(u8, u64)>> {
    let mut header = [0u8; FRAME_HEADER_BYTES];
    let mut filled = 0;
    while filled < header.len() {
        match reader.read(&mut header[filled..]) {
            Ok(0) if filled == 0 => return Ok(None),
            Ok(0) => return Err(anyhow!("Audio pipe closed inside a frame header")),
            Ok(n) => filled += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e.into()),
        }
    }
    let kind = header[0];
    let generation = u64::from_le_bytes(header[1..9].try_into().unwrap());
    let len = u32::from_le_bytes(header[9..13].try_into().unwrap()) as usize;
    anyhow::ensure!(
        len <= MAX_AUDIO_FRAME_BYTES,
        "Audio frame of {len} bytes exceeds the {MAX_AUDIO_FRAME_BYTES} byte limit"
    );
    payload.clear();
    payload.resize(len, 0);
    reader
        .read_exact(payload)
        .map_err(|e| anyhow!("Audio pipe closed inside a frame: {e}"))?;
    Ok(Some((kind, generation)))
}

fn pcm16_to_f32(payload: &[u8]) -> impl Iterator<Item = f32> + '_ {
    payload
        .chunks_exact(2)
        .map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0)
}

fn f32_to_pcm16(samples: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(samples.len() * 2);
    for &s in samples {
        let v = (s.clamp(-1.0, 1.0) * 32767.0).round() as i16;
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

fn ms(samples: u64) -> u64 {
    samples.saturating_mul(1000) / u64::from(HEADLESS_SAMPLE_RATE)
}

fn samples_in(duration: Duration) -> usize {
    (duration.as_nanos() * u128::from(HEADLESS_SAMPLE_RATE)).div_ceil(1_000_000_000) as usize
}

fn duration_of(samples: usize) -> Duration {
    Duration::from_nanos(samples as u64 * 1_000_000_000 / u64::from(HEADLESS_SAMPLE_RATE))
}

/// Host PCM to the 16 kHz blocks the turn detector consumes.
struct CaptureDecoder {
    resampler: StreamResampler,
    pending: Vec<f32>,
}

impl CaptureDecoder {
    fn new() -> Result<Self> {
        Ok(Self {
            resampler: StreamResampler::new(HEADLESS_SAMPLE_RATE, CAPTURE_TARGET_RATE)?,
            pending: Vec::new(),
        })
    }

    fn pcm(&mut self, payload: &[u8], on_input: &mut dyn FnMut(CaptureEvent<'_>)) {
        let samples: Vec<f32> = pcm16_to_f32(payload).collect();
        self.pending.extend(self.resampler.process(&samples));
        let mut used = 0;
        while self.pending.len() - used >= CAPTURE_BLOCK_FRAMES {
            on_input(CaptureEvent::Frame(
                &self.pending[used..used + CAPTURE_BLOCK_FRAMES],
            ));
            used += CAPTURE_BLOCK_FRAMES;
        }
        self.pending.drain(..used);
    }

    fn clear(&mut self, on_input: &mut dyn FnMut(CaptureEvent<'_>)) {
        self.resampler.reset();
        self.pending.clear();
        on_input(CaptureEvent::Gap);
    }
}

struct OutFrame {
    kind: u8,
    generation: u64,
    payload: Vec<u8>,
}

impl OutFrame {
    fn samples(&self) -> usize {
        self.payload.len() / 2
    }
    /// What the frame adds to `output_queued_frames`: its samples, one for an end marker.
    fn units(&self) -> usize {
        match self.kind {
            PCM_OUT => self.samples(),
            END_OUT => 1,
            _ => 0,
        }
    }
}

struct State {
    queue: VecDeque<OutFrame>,
    queued_units: usize,
    queued_samples: usize,
    /// Units of the frame being written and its generation.
    writing: Option<(u64, usize)>,
    generation: u64,
    paused: bool,
    closed: bool,
    generated: u64,
    sent: u64,
    discarded: u64,
    /// When the host will have played everything written so far.
    buffered_until: Instant,
}

impl State {
    fn remaining(&self, now: Instant) -> usize {
        samples_in(self.buffered_until.saturating_duration_since(now))
    }
    fn enqueue(&mut self, frame: OutFrame) {
        self.queued_units += frame.units();
        if frame.kind == PCM_OUT {
            self.queued_samples += frame.samples();
        }
        self.queue.push_back(frame);
    }
    fn dequeue(&mut self) -> Option<OutFrame> {
        let frame = self.queue.pop_front()?;
        self.queued_units -= frame.units();
        if frame.kind == PCM_OUT {
            self.queued_samples -= frame.samples();
        }
        Some(frame)
    }
}

struct Shared {
    state: Mutex<State>,
    wake: Condvar,
    failed: AtomicBool,
    failure: Mutex<Option<String>>,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
    fn fail(&self, reason: String) {
        if !self.lock().closed {
            self.failure
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .get_or_insert(reason);
            self.failed.store(true, Ordering::Release);
        }
        self.wake.notify_all();
    }
}

pub type CaptureCallback = Box<dyn FnMut(CaptureEvent<'_>) + Send>;

/// Audio I/O over the headless pipe, mirroring the output half of [`crate::AudioIo`].
/// Dropping it closes the pipe.
pub struct HeadlessAudioIo {
    shared: Arc<Shared>,
    close: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    writer: Option<JoinHandle<()>>,
}

impl HeadlessAudioIo {
    /// Connects to the host's loopback listener and authenticates with the per-process
    /// nonce. Only loopback is ever contacted.
    pub fn connect(port: u16, token: &str, on_input: CaptureCallback) -> Result<Self> {
        anyhow::ensure!(
            token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()),
            "Invalid headless audio token"
        );
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        let mut stream = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT)
            .map_err(|e| anyhow!("Cannot connect the headless audio pipe: {e}"))?;
        stream.set_nodelay(true)?;
        stream.write_all(token.as_bytes())?;
        stream.flush()?;
        let reader = stream.try_clone()?;
        let writer = stream.try_clone()?;
        Self::from_parts(
            reader,
            writer,
            move || {
                let _ = stream.shutdown(Shutdown::Both);
            },
            on_input,
        )
    }

    /// The transport-independent core. `close` must unblock a pending read on `reader`.
    pub fn from_parts<R, W>(
        reader: R,
        writer: W,
        close: impl FnOnce() + Send + 'static,
        mut on_input: CaptureCallback,
    ) -> Result<Self>
    where
        R: Read + Send + 'static,
        W: Write + Send + 'static,
    {
        let mut decoder = CaptureDecoder::new()?;
        let shared = Arc::new(Shared {
            state: Mutex::new(State {
                queue: VecDeque::new(),
                queued_units: 0,
                queued_samples: 0,
                writing: None,
                generation: 0,
                paused: false,
                closed: false,
                generated: 0,
                sent: 0,
                discarded: 0,
                buffered_until: Instant::now(),
            }),
            wake: Condvar::new(),
            failed: AtomicBool::new(false),
            failure: Mutex::new(None),
        });
        let read_shared = shared.clone();
        // Detached: a reader blocked on a transport that `close` cannot interrupt must
        // not hold up shutdown. It exits on its next read.
        std::thread::spawn(move || {
            let mut reader = reader;
            let mut payload = Vec::new();
            let result = (|| -> Result<()> {
                loop {
                    let Some((kind, _)) = read_frame(&mut reader, &mut payload)? else {
                        anyhow::bail!("Headless audio pipe closed");
                    };
                    if read_shared.lock().closed {
                        return Ok(());
                    }
                    match kind {
                        PCM_IN => {
                            anyhow::ensure!(payload.len() % 2 == 0, "Odd-length PCM input frame");
                            decoder.pcm(&payload, &mut *on_input);
                        }
                        CLEAR_IN => {
                            anyhow::ensure!(payload.is_empty(), "CLEAR_IN carries no payload");
                            decoder.clear(&mut *on_input);
                        }
                        other => anyhow::bail!("Unknown audio frame type {other:#04x}"),
                    }
                }
            })();
            if let Err(e) = result {
                read_shared.fail(e.to_string());
            }
        });
        let write_shared = shared.clone();
        let writer = std::thread::spawn(move || write_loop(&write_shared, writer));
        Ok(Self {
            shared,
            close: Mutex::new(Some(Box::new(close))),
            writer: Some(writer),
        })
    }

    /// Holds output while paused; queued audio is kept. Barge-in still flushes.
    pub fn set_paused(&self, paused: bool) {
        self.shared.lock().paused = paused;
        self.shared.wake.notify_all();
    }

    pub fn is_paused(&self) -> bool {
        self.shared.lock().paused
    }

    /// True once the pipe closed or errored.
    pub fn failed(&self) -> bool {
        self.shared.failed.load(Ordering::Acquire)
    }

    pub fn failure(&self) -> Option<String> {
        self.shared
            .failure
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Queue mono f32 samples at 24 kHz for the host, tagged with the current generation.
    pub fn push_output(&self, samples: &[f32]) -> Result<()> {
        self.check_open()?;
        let mut state = self.shared.lock();
        anyhow::ensure!(
            state.queued_samples + samples.len() <= MAX_QUEUED_SAMPLES,
            "Bounded playback queue is full"
        );
        let generation = state.generation;
        for chunk in samples.chunks(OUT_CHUNK_SAMPLES) {
            state.enqueue(OutFrame {
                kind: PCM_OUT,
                generation,
                payload: f32_to_pcm16(chunk),
            });
        }
        state.generated += samples.len() as u64;
        drop(state);
        self.shared.wake.notify_all();
        Ok(())
    }

    /// Marks the end of an utterance, after its last samples.
    pub fn finish_output(&self) -> Result<()> {
        self.check_open()?;
        let mut state = self.shared.lock();
        let generation = state.generation;
        state.enqueue(OutFrame {
            kind: END_OUT,
            generation,
            payload: Vec::new(),
        });
        drop(state);
        self.shared.wake.notify_all();
        Ok(())
    }

    /// Barge-in: start a new generation, drop everything not yet written and tell the
    /// host to discard what it still holds.
    pub fn flush_output(&self) {
        let mut state = self.shared.lock();
        let now = Instant::now();
        state.generation += 1;
        state.queue.clear();
        state.queued_units = 0;
        state.queued_samples = 0;
        state.discarded += state.remaining(now) as u64;
        state.buffered_until = now;
        let generation = state.generation;
        state.enqueue(OutFrame {
            kind: FLUSH_OUT,
            generation,
            payload: Vec::new(),
        });
        drop(state);
        self.shared.wake.notify_all();
    }

    pub fn playback_progress(&self) -> PlaybackProgress {
        let state = self.shared.lock();
        let remaining = state.remaining(Instant::now()) as u64;
        let played = state
            .sent
            .saturating_sub(state.discarded)
            .saturating_sub(remaining);
        PlaybackProgress {
            played_ms: ms(played),
            generated_ms: ms(state.generated),
        }
    }

    /// Output samples still to be written or still playing on the host by the pacing
    /// clock, plus one per unwritten end marker. Zero means everything was heard.
    pub fn output_queued_frames(&self) -> usize {
        let state = self.shared.lock();
        let writing = state
            .writing
            .filter(|(generation, _)| *generation == state.generation)
            .map_or(0, |(_, units)| units);
        state.queued_units + writing + state.remaining(Instant::now())
    }

    fn check_open(&self) -> Result<()> {
        anyhow::ensure!(
            !self.failed(),
            "Headless audio pipe failed: {}",
            self.failure().unwrap_or_default()
        );
        Ok(())
    }
}

fn write_loop<W: Write>(shared: &Shared, mut writer: W) {
    loop {
        let frame = {
            let mut state = shared.lock();
            loop {
                if state.closed || shared.failed.load(Ordering::Acquire) {
                    return;
                }
                let Some((kind, generation)) = state.queue.front().map(|f| (f.kind, f.generation))
                else {
                    state = shared
                        .wake
                        .wait(state)
                        .unwrap_or_else(PoisonError::into_inner);
                    continue;
                };
                if kind == FLUSH_OUT {
                    break state.dequeue().unwrap();
                }
                if state.paused {
                    state = shared
                        .wake
                        .wait(state)
                        .unwrap_or_else(PoisonError::into_inner);
                    continue;
                }
                if generation != state.generation {
                    state.dequeue();
                    continue;
                }
                if kind == PCM_OUT {
                    let lead = state
                        .buffered_until
                        .saturating_duration_since(Instant::now());
                    let limit = Duration::from_millis(OUTPUT_LEAD_MS);
                    if lead > limit {
                        state = shared
                            .wake
                            .wait_timeout(state, lead - limit)
                            .unwrap_or_else(PoisonError::into_inner)
                            .0;
                        continue;
                    }
                }
                let frame = state.dequeue().unwrap();
                state.writing = Some((frame.generation, frame.units()));
                break frame;
            }
        };
        let bytes = encode_frame(frame.kind, frame.generation, &frame.payload);
        if let Err(e) = writer.write_all(&bytes).and_then(|()| writer.flush()) {
            shared.fail(format!("Headless audio pipe write failed: {e}"));
            return;
        }
        let mut state = shared.lock();
        state.writing = None;
        // A frame overtaken by a flush mid-write is discarded by the host's fence.
        if frame.kind == PCM_OUT && frame.generation == state.generation {
            let now = Instant::now();
            state.sent += frame.samples() as u64;
            state.buffered_until = state.buffered_until.max(now) + duration_of(frame.samples());
        }
    }
}

impl Drop for HeadlessAudioIo {
    fn drop(&mut self) {
        self.shared.lock().closed = true;
        self.shared.wake.notify_all();
        let close = self.close.get_mut().unwrap_or_else(PoisonError::into_inner);
        if let Some(close) = close.take() {
            close();
        }
        if let Some(writer) = self.writer.take() {
            let _ = writer.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[derive(Debug, PartialEq)]
    enum Event {
        Frame(Vec<f32>),
        Gap,
    }

    fn record(events: &mut Vec<Event>, event: CaptureEvent<'_>) {
        events.push(match event {
            CaptureEvent::Frame(block) => Event::Frame(block.to_vec()),
            CaptureEvent::Gap => Event::Gap,
        });
    }

    fn sine_pcm(freq: f32, samples: usize, amplitude: f32) -> Vec<u8> {
        (0..samples)
            .flat_map(|i| {
                let t = i as f32 / HEADLESS_SAMPLE_RATE as f32;
                let v = (amplitude * (2.0 * std::f32::consts::PI * freq * t).sin() * 32767.0)
                    .round() as i16;
                v.to_le_bytes()
            })
            .collect()
    }

    fn decode(chunk_bytes: usize, pcm: &[u8]) -> Vec<Event> {
        let mut decoder = CaptureDecoder::new().unwrap();
        let mut events = vec![];
        for chunk in pcm.chunks(chunk_bytes) {
            decoder.pcm(chunk, &mut |e| record(&mut events, e));
        }
        events
    }

    fn flatten(events: &[Event]) -> Vec<f32> {
        events
            .iter()
            .flat_map(|e| match e {
                Event::Frame(block) => block.clone(),
                Event::Gap => panic!("unexpected gap"),
            })
            .collect()
    }

    #[test]
    fn frame_header_layout_is_fixed() {
        let frame = encode_frame(PCM_OUT, 0x0102030405060708, &[1, 2, 3, 4]);
        assert_eq!(
            frame,
            [0x11, 8, 7, 6, 5, 4, 3, 2, 1, 4, 0, 0, 0, 1, 2, 3, 4]
        );
        let mut payload = vec![];
        let got = read_frame(&mut frame.as_slice(), &mut payload).unwrap();
        assert_eq!(got, Some((PCM_OUT, 0x0102030405060708)));
        assert_eq!(payload, [1, 2, 3, 4]);
        assert!(read_frame(&mut [].as_slice(), &mut payload)
            .unwrap()
            .is_none());
        assert!(read_frame(&mut frame[..5].as_ref(), &mut payload).is_err());
        assert!(read_frame(&mut frame[..15].as_ref(), &mut payload).is_err());
        let oversized = encode_frame(PCM_IN, 0, &[]);
        let mut oversized = oversized;
        oversized[9..13].copy_from_slice(&(MAX_AUDIO_FRAME_BYTES as u32 + 1).to_le_bytes());
        assert!(read_frame(&mut oversized.as_slice(), &mut payload).is_err());
    }

    #[test]
    fn capture_resamples_24k_to_16k_blocks_preserving_pitch_and_duration() {
        let seconds = 2;
        let pcm = sine_pcm(1000.0, HEADLESS_SAMPLE_RATE as usize * seconds, 0.5);
        let events = decode(pcm.len(), &pcm);
        assert!(events
            .iter()
            .all(|e| matches!(e, Event::Frame(b) if b.len() == CAPTURE_BLOCK_FRAMES)));
        let out = flatten(&events);
        let expected = CAPTURE_TARGET_RATE as usize * seconds;
        assert!(
            out.len() <= expected && out.len() + 2 * CAPTURE_BLOCK_FRAMES + 320 >= expected,
            "duration {} vs {expected}",
            out.len()
        );
        let settled = &out[800..];
        let peak = settled.iter().fold(0.0f32, |m, s| m.max(s.abs()));
        assert!((peak - 0.5).abs() < 0.03, "peak {peak}");
        let crossings = settled
            .windows(2)
            .filter(|w| w[0] <= 0.0 && w[1] > 0.0)
            .count();
        let seconds_out = settled.len() as f32 / CAPTURE_TARGET_RATE as f32;
        let freq = crossings as f32 / seconds_out;
        assert!((freq - 1000.0).abs() < 20.0, "frequency {freq}");
    }

    #[test]
    fn capture_is_independent_of_input_chunking() {
        let pcm = sine_pcm(440.0, 12_000, 0.4);
        let whole = flatten(&decode(pcm.len(), &pcm));
        assert!(!whole.is_empty());
        for chunk in [2, 14, 666, 1920, 7000] {
            assert_eq!(flatten(&decode(chunk, &pcm)), whole, "chunk {chunk}");
        }
    }

    #[test]
    fn pcm16_converts_by_dividing_by_32768() {
        let payload: Vec<u8> = [-32768i16, 0, 16384, 32767]
            .into_iter()
            .flat_map(i16::to_le_bytes)
            .collect();
        let got: Vec<f32> = pcm16_to_f32(&payload).collect();
        assert_eq!(got, [-1.0, 0.0, 0.5, 32767.0 / 32768.0]);
    }

    #[test]
    fn clear_in_emits_a_gap_and_restarts_the_resampler() {
        let pcm = sine_pcm(300.0, 4800, 0.3);
        let fresh = flatten(&decode(pcm.len(), &pcm));
        let mut decoder = CaptureDecoder::new().unwrap();
        let mut events = vec![];
        decoder.pcm(&sine_pcm(900.0, 5000, 0.9), &mut |e| record(&mut events, e));
        events.clear();
        decoder.clear(&mut |e| record(&mut events, e));
        assert_eq!(events, [Event::Gap]);
        assert!(decoder.pending.is_empty());
        decoder.pcm(&pcm, &mut |e| record(&mut events, e));
        assert_eq!(flatten(&events[1..]), fresh);
    }

    struct ChannelReader {
        rx: mpsc::Receiver<Vec<u8>>,
        buffer: Vec<u8>,
        at: usize,
    }
    impl Read for ChannelReader {
        fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
            if self.at == self.buffer.len() {
                match self.rx.recv() {
                    Ok(next) => {
                        self.buffer = next;
                        self.at = 0;
                    }
                    Err(_) => return Ok(0),
                }
            }
            let n = out.len().min(self.buffer.len() - self.at);
            out[..n].copy_from_slice(&self.buffer[self.at..self.at + n]);
            self.at += n;
            Ok(n)
        }
    }

    #[derive(Clone, Default)]
    struct Sink(Arc<Mutex<Vec<u8>>>);
    impl Write for Sink {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(data);
            Ok(data.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    impl Sink {
        fn frames(&self) -> Vec<(u8, u64, Vec<u8>)> {
            let bytes = self.0.lock().unwrap().clone();
            let mut rest = bytes.as_slice();
            let mut frames = vec![];
            let mut payload = vec![];
            while let Some((kind, generation)) = read_frame(&mut rest, &mut payload).unwrap() {
                frames.push((kind, generation, payload.clone()));
            }
            frames
        }
    }

    fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !done() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    struct Harness {
        io: HeadlessAudioIo,
        host: mpsc::Sender<Vec<u8>>,
        sink: Sink,
        events: Arc<Mutex<Vec<Event>>>,
    }
    fn harness() -> Harness {
        let (host, rx) = mpsc::channel();
        let sink = Sink::default();
        let events = Arc::new(Mutex::new(vec![]));
        let seen = events.clone();
        let io = HeadlessAudioIo::from_parts(
            ChannelReader {
                rx,
                buffer: vec![],
                at: 0,
            },
            sink.clone(),
            || {},
            Box::new(move |e| record(&mut seen.lock().unwrap(), e)),
        )
        .unwrap();
        Harness {
            io,
            host,
            sink,
            events,
        }
    }

    #[test]
    fn pipe_input_delivers_blocks_and_clear_in_gap_in_order() {
        let h = harness();
        let pcm = sine_pcm(500.0, 4800, 0.3);
        let expected = decode(pcm.len(), &pcm);
        h.host.send(encode_frame(PCM_IN, 7, &pcm)).unwrap();
        h.host.send(encode_frame(CLEAR_IN, 8, &[])).unwrap();
        h.host.send(encode_frame(PCM_IN, 9, &pcm)).unwrap();
        wait_until("input events", || {
            h.events.lock().unwrap().len() >= expected.len() * 2 + 1
        });
        let events = h.events.lock().unwrap();
        assert_eq!(&events[..expected.len()], expected.as_slice());
        assert_eq!(events[expected.len()], Event::Gap);
        assert_eq!(&events[expected.len() + 1..], expected.as_slice());
        assert!(!h.io.failed());
    }

    #[test]
    fn malformed_input_fails_the_pipe() {
        for bad in [
            encode_frame(PCM_IN, 0, &[0, 0, 0]),
            encode_frame(CLEAR_IN, 0, &[0, 0]),
            encode_frame(0x7f, 0, &[]),
        ] {
            let h = harness();
            h.host.send(bad).unwrap();
            wait_until("failure", || h.io.failed());
            assert!(h.io.push_output(&[0.0]).is_err());
            assert!(h.io.failure().is_some());
        }
        let h = harness();
        drop(h.host);
        wait_until("closed pipe", || h.io.failed());
    }

    #[test]
    fn output_is_framed_pcm16_and_drains_after_end_out() {
        let h = harness();
        h.io.push_output(&[0.5, -0.5, 2.0, -2.0, 0.0]).unwrap();
        let long: Vec<f32> = vec![0.25; 2000];
        h.io.push_output(&long).unwrap();
        h.io.finish_output().unwrap();
        assert!(h.io.output_queued_frames() > 0);
        wait_until("drain", || h.io.output_queued_frames() == 0);
        let frames = h.sink.frames();
        assert!(frames.iter().all(|(_, generation, _)| *generation == 0));
        assert_eq!(frames.last().unwrap().0, END_OUT);
        assert!(frames.last().unwrap().2.is_empty());
        let pcm: Vec<&(u8, u64, Vec<u8>)> = frames.iter().filter(|f| f.0 == PCM_OUT).collect();
        assert!(pcm.iter().all(|f| f.2.len() % 2 == 0 && f.2.len() <= 1920));
        let samples: Vec<i16> = pcm
            .iter()
            .flat_map(|f| {
                f.2.chunks_exact(2)
                    .map(|b| i16::from_le_bytes([b[0], b[1]]))
            })
            .collect();
        assert_eq!(samples.len(), 2005);
        assert_eq!(samples[..5], [16384, -16384, 32767, -32767, 0]);
        assert!(samples[5..].iter().all(|s| *s == 8192));
        let progress = h.io.playback_progress();
        assert_eq!(progress.generated_ms, 2005 * 1000 / 24_000);
        assert_eq!(progress.played_ms, progress.generated_ms);
    }

    #[test]
    fn flush_discards_stale_queued_audio_and_fences_the_generation() {
        let h = harness();
        let two_seconds = vec![0.1f32; HEADLESS_SAMPLE_RATE as usize * 2];
        h.io.push_output(&two_seconds).unwrap();
        wait_until("first frame", || !h.sink.frames().is_empty());
        h.io.flush_output();
        assert_eq!(h.io.output_queued_frames(), 0);
        h.io.push_output(&[0.2; 480]).unwrap();
        h.io.finish_output().unwrap();
        wait_until("drain", || h.io.output_queued_frames() == 0);
        let frames = h.sink.frames();
        let flush = frames.iter().position(|f| f.0 == FLUSH_OUT).unwrap();
        assert_eq!(frames[flush].1, 1);
        assert!(frames[..flush].iter().all(|f| f.0 == PCM_OUT && f.1 == 0));
        assert!(frames[flush + 1..].iter().all(|f| f.1 == 1));
        assert_eq!(frames[flush + 1].0, PCM_OUT);
        assert_eq!(frames.last().unwrap().0, END_OUT);
        let old: usize = frames[..flush].iter().map(|f| f.2.len() / 2).sum();
        assert!(
            old < two_seconds.len() / 2,
            "stale queued audio was written: {old}"
        );
        let progress = h.io.playback_progress();
        assert!(progress.played_ms <= progress.generated_ms);
        assert!(progress.played_ms < 1000);
    }

    #[test]
    fn pause_holds_audio_but_not_a_flush() {
        let h = harness();
        h.io.set_paused(true);
        assert!(h.io.is_paused());
        h.io.push_output(&[0.3; 960]).unwrap();
        std::thread::sleep(Duration::from_millis(60));
        assert!(h.sink.frames().is_empty());
        assert_eq!(h.io.output_queued_frames(), 960);
        h.io.flush_output();
        wait_until("flush", || h.sink.frames().len() == 1);
        assert_eq!(h.sink.frames()[0].0, FLUSH_OUT);
        h.io.push_output(&[0.3; 960]).unwrap();
        std::thread::sleep(Duration::from_millis(60));
        assert_eq!(h.sink.frames().len(), 1);
        h.io.set_paused(false);
        wait_until("resumed audio", || h.sink.frames().len() == 2);
        assert_eq!(h.sink.frames()[1].1, 1);
    }

    #[test]
    fn queued_output_is_bounded() {
        let h = harness();
        h.io.set_paused(true);
        let max = vec![0.0f32; MAX_QUEUED_SAMPLES];
        h.io.push_output(&max).unwrap();
        assert!(h.io.push_output(&[0.0]).is_err());
        h.io.flush_output();
        h.io.push_output(&[0.0]).unwrap();
    }
}
