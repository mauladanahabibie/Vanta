use danzz_runtime_proto::{RpcError, Rectangle};
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::{ExtendedColorType, ImageEncoder, ImageFormat};
use pipewire as pw;
use pw::spa::buffer::ChunkFlags;
use pw::spa::param::format::{FormatProperties, MediaSubtype, MediaType};
use pw::spa::param::format_utils::parse_format;
use pw::spa::param::video::{VideoFormat, VideoInfoRaw};
use pw::spa::param::ParamType;
use pw::spa::pod::serialize::PodSerializer;
use pw::spa::pod::{object, property, Pod, Value};
use pw::spa::utils::{Direction, Fraction, Rectangle as SpaRectangle, SpaTypes};
use pw::stream::{StreamFlags, StreamState};
use std::os::fd::OwnedFd;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::watch;

#[derive(Debug, Clone)]
pub struct RawVideoFrame {
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub stride: u32,
    pub is_bgra: bool,
    pub seq: u64,
}

#[derive(Default)]
struct FrameSlot {
    latest: Option<RawVideoFrame>,
    error: Option<String>,
}

/// Shared frame buffer between the PipeWire capture thread and async readers.
pub struct SharedFrameState {
    slot: Mutex<FrameSlot>,
    version_tx: watch::Sender<u64>,
    seq: AtomicU64,
}

impl Default for SharedFrameState {
    fn default() -> Self {
        Self::new()
    }
}

impl SharedFrameState {
    pub fn new() -> Self {
        let (version_tx, _rx) = watch::channel(0u64);
        Self {
            slot: Mutex::new(FrameSlot::default()),
            version_tx,
            seq: AtomicU64::new(0),
        }
    }

    pub fn push_frame(&self, frame: RawVideoFrame) {
        if let Ok(mut guard) = self.slot.lock() {
            guard.latest = Some(frame);
            guard.error = None;
        }
        self.version_tx.send_modify(|v| *v = v.wrapping_add(1));
    }

    pub fn set_error(&self, message: String) {
        if let Ok(mut guard) = self.slot.lock() {
            guard.error = Some(message);
        }
        self.version_tx.send_modify(|v| *v = v.wrapping_add(1));
    }

    pub fn has_error(&self) -> bool {
        self.slot
            .lock()
            .map(|guard| guard.error.is_some())
            .unwrap_or(true)
    }
}

/// Convert raw BGRA/RGBA frame bytes (with arbitrary row stride) into PNG or JPEG bytes.
pub fn encode_frame_bytes(
    rgba_or_bgra: &[u8],
    width: u32,
    height: u32,
    stride: u32,
    is_bgra: bool,
    format: ImageFormat,
    quality: u8,
) -> Result<Vec<u8>, RpcError> {
    if width == 0 || height == 0 {
        return Err(RpcError::invalid_argument(
            "frame width and height must be positive",
        ));
    }
    if !(30..=100).contains(&quality) {
        return Err(RpcError::invalid_argument(
            "image quality must be between 30 and 100",
        ));
    }
    let row_bytes = (width as usize)
        .checked_mul(4)
        .ok_or_else(|| RpcError::invalid_argument("frame width overflows row byte size"))?;
    let stride_usize = stride as usize;
    if stride_usize < row_bytes {
        return Err(RpcError::invalid_argument(format!(
            "frame stride {stride} is smaller than row width {row_bytes}"
        )));
    }
    let required_bytes = (height as usize - 1)
        .checked_mul(stride_usize)
        .and_then(|v| v.checked_add(row_bytes))
        .ok_or_else(|| RpcError::invalid_argument("frame dimensions overflow buffer size"))?;
    if rgba_or_bgra.len() < required_bytes {
        return Err(RpcError::invalid_argument(format!(
            "frame buffer length {} is smaller than required {} bytes",
            rgba_or_bgra.len(),
            required_bytes
        )));
    }

    let pixel_count = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| RpcError::invalid_argument("frame pixel count overflows"))?;

    match format {
        ImageFormat::Png => {
            let mut rgba = Vec::with_capacity(pixel_count * 4);
            for y in 0..height as usize {
                let start = y * stride_usize;
                let row = &rgba_or_bgra[start..start + row_bytes];
                if is_bgra {
                    for px in row.chunks_exact(4) {
                        rgba.extend_from_slice(&[px[2], px[1], px[0], px[3]]);
                    }
                } else {
                    rgba.extend_from_slice(row);
                }
            }
            let mut out = Vec::new();
            PngEncoder::new(&mut out)
                .write_image(&rgba, width, height, ExtendedColorType::Rgba8)
                .map_err(|err| RpcError::internal_error(format!("PNG encode failed: {err}")))?;
            Ok(out)
        }
        ImageFormat::Jpeg => {
            let mut rgb = Vec::with_capacity(pixel_count * 3);
            for y in 0..height as usize {
                let start = y * stride_usize;
                let row = &rgba_or_bgra[start..start + row_bytes];
                if is_bgra {
                    for px in row.chunks_exact(4) {
                        rgb.extend_from_slice(&[px[2], px[1], px[0]]);
                    }
                } else {
                    for px in row.chunks_exact(4) {
                        rgb.extend_from_slice(&[px[0], px[1], px[2]]);
                    }
                }
            }
            let mut out = Vec::new();
            JpegEncoder::new_with_quality(&mut out, quality)
                .write_image(&rgb, width, height, ExtendedColorType::Rgb8)
                .map_err(|err| RpcError::internal_error(format!("JPEG encode failed: {err}")))?;
            Ok(out)
        }
        other => Err(RpcError::invalid_argument(format!(
            "unsupported screenshot format '{other:?}'"
        ))),
    }
}

/// Paint solid black over frame-local rectangles in an RGBA/BGRA buffer for privacy redaction.
pub fn mask_frame_rects(
    rgba_or_bgra: &mut [u8],
    width: u32,
    height: u32,
    stride: u32,
    rects: &[Rectangle],
) {
    let stride_usize = stride as usize;
    let w_i64 = i64::from(width);
    let h_i64 = i64::from(height);

    for rect in rects {
        if rect.width == 0 || rect.height == 0 {
            continue;
        }
        let x0 = i64::from(rect.x).clamp(0, w_i64) as usize;
        let y0 = i64::from(rect.y).clamp(0, h_i64) as usize;
        let x1 = (i64::from(rect.x) + i64::from(rect.width)).clamp(0, w_i64) as usize;
        let y1 = (i64::from(rect.y) + i64::from(rect.height)).clamp(0, h_i64) as usize;
        if x0 >= x1 || y0 >= y1 {
            continue;
        }

        for y in y0..y1 {
            let row_start = y * stride_usize;
            for x in x0..x1 {
                let px = row_start + x * 4;
                if px + 4 <= rgba_or_bgra.len() {
                    rgba_or_bgra[px] = 0;
                    rgba_or_bgra[px + 1] = 0;
                    rgba_or_bgra[px + 2] = 0;
                    rgba_or_bgra[px + 3] = 255;
                }
            }
        }
    }
}

/// Convert raw BGRA/RGBA frame bytes into PNG or JPEG bytes, optionally downscaling to `max_width`.
pub fn encode_frame_bytes_scaled(
    rgba_or_bgra: &[u8],
    width: u32,
    height: u32,
    stride: u32,
    is_bgra: bool,
    format: ImageFormat,
    quality: u8,
    max_width: Option<u32>,
) -> Result<(Vec<u8>, u32, u32), RpcError> {
    let target_w = match max_width {
        Some(mw) if mw > 0 && width > mw => mw,
        _ => {
            let bytes = encode_frame_bytes(
                rgba_or_bgra,
                width,
                height,
                stride,
                is_bgra,
                format,
                quality,
            )?;
            return Ok((bytes, width, height));
        }
    };

    if width == 0 || height == 0 {
        return Err(RpcError::invalid_argument(
            "frame width and height must be positive",
        ));
    }
    if !(30..=100).contains(&quality) {
        return Err(RpcError::invalid_argument(
            "image quality must be between 30 and 100",
        ));
    }
    let row_bytes = (width as usize)
        .checked_mul(4)
        .ok_or_else(|| RpcError::invalid_argument("frame width overflows row byte size"))?;
    let stride_usize = stride as usize;
    if stride_usize < row_bytes {
        return Err(RpcError::invalid_argument(format!(
            "frame stride {stride} is smaller than row width {row_bytes}"
        )));
    }
    let required_bytes = (height as usize - 1)
        .checked_mul(stride_usize)
        .and_then(|v| v.checked_add(row_bytes))
        .ok_or_else(|| RpcError::invalid_argument("frame dimensions overflow buffer size"))?;
    if rgba_or_bgra.len() < required_bytes {
        return Err(RpcError::invalid_argument(format!(
            "frame buffer length {} is smaller than required {} bytes",
            rgba_or_bgra.len(),
            required_bytes
        )));
    }

    let target_h = ((height as u64 * target_w as u64) / width as u64).max(1) as u32;
    let dst_pixels = (target_w as usize)
        .checked_mul(target_h as usize)
        .ok_or_else(|| RpcError::invalid_argument("scaled frame dimensions overflow"))?;

    match format {
        ImageFormat::Jpeg => {
            let mut rgb = Vec::with_capacity(dst_pixels * 3);
            for dy in 0..target_h as usize {
                let sy = (dy * height as usize) / target_h as usize;
                let row_start = sy * stride_usize;
                for dx in 0..target_w as usize {
                    let sx = (dx * width as usize) / target_w as usize;
                    let px = row_start + sx * 4;
                    if is_bgra {
                        rgb.extend_from_slice(&[
                            rgba_or_bgra[px + 2],
                            rgba_or_bgra[px + 1],
                            rgba_or_bgra[px],
                        ]);
                    } else {
                        rgb.extend_from_slice(&[
                            rgba_or_bgra[px],
                            rgba_or_bgra[px + 1],
                            rgba_or_bgra[px + 2],
                        ]);
                    }
                }
            }
            let mut out = Vec::new();
            JpegEncoder::new_with_quality(&mut out, quality)
                .write_image(&rgb, target_w, target_h, ExtendedColorType::Rgb8)
                .map_err(|err| RpcError::internal_error(format!("JPEG encode failed: {err}")))?;
            Ok((out, target_w, target_h))
        }
        ImageFormat::Png => {
            let mut rgba = Vec::with_capacity(dst_pixels * 4);
            for dy in 0..target_h as usize {
                let sy = (dy * height as usize) / target_h as usize;
                let row_start = sy * stride_usize;
                for dx in 0..target_w as usize {
                    let sx = (dx * width as usize) / target_w as usize;
                    let px = row_start + sx * 4;
                    if is_bgra {
                        rgba.extend_from_slice(&[
                            rgba_or_bgra[px + 2],
                            rgba_or_bgra[px + 1],
                            rgba_or_bgra[px],
                            rgba_or_bgra[px + 3],
                        ]);
                    } else {
                        rgba.extend_from_slice(&rgba_or_bgra[px..px + 4]);
                    }
                }
            }
            let mut out = Vec::new();
            PngEncoder::new(&mut out)
                .write_image(&rgba, target_w, target_h, ExtendedColorType::Rgba8)
                .map_err(|err| RpcError::internal_error(format!("PNG encode failed: {err}")))?;
            Ok((out, target_w, target_h))
        }
        other => Err(RpcError::invalid_argument(format!(
            "unsupported screenshot format '{other:?}'"
        ))),
    }
}

pub struct PipeWireStreamHandle {
    stop_tx: Option<pw::channel::Sender<()>>,
    join: Option<std::thread::JoinHandle<()>>,
    shared: Arc<SharedFrameState>,
}

impl PipeWireStreamHandle {
    pub fn spawn(fd: OwnedFd, node_id: u32) -> Result<Self, RpcError> {
        let shared = Arc::new(SharedFrameState::new());
        let thread_shared = Arc::clone(&shared);
        let (stop_tx, stop_rx) = pw::channel::channel::<()>();

        let join = std::thread::Builder::new()
            .name(format!("danzz-pw-{node_id}"))
            .spawn(move || {
                if let Err(err) = run_pipewire_loop(fd, node_id, stop_rx, &thread_shared) {
                    thread_shared.set_error(err);
                }
            })
            .map_err(|err| {
                RpcError::internal_error(format!("failed to spawn PipeWire capture thread: {err}"))
            })?;

        Ok(Self {
            stop_tx: Some(stop_tx),
            join: Some(join),
            shared,
        })
    }

    /// Construct a handle backed by an external frame state (used in unit tests).
    pub fn from_shared(shared: Arc<SharedFrameState>) -> Self {
        Self {
            stop_tx: None,
            join: None,
            shared,
        }
    }

    pub fn is_errored(&self) -> bool {
        self.shared.has_error()
    }

    pub async fn grab_encoded(
        &self,
        format: ImageFormat,
        quality: u8,
        timeout: Duration,
    ) -> Result<(Vec<u8>, Rectangle), RpcError> {
        self.grab_encoded_scaled(format, quality, None, None, timeout)
            .await
    }

    pub async fn grab_encoded_scaled(
        &self,
        format: ImageFormat,
        quality: u8,
        max_width: Option<u32>,
        redact_rects: Option<&[Rectangle]>,
        timeout: Duration,
    ) -> Result<(Vec<u8>, Rectangle), RpcError> {
        let mut frame = self.wait_for_frame(timeout).await?;
        if let Some(rects) = redact_rects {
            if !rects.is_empty() {
                mask_frame_rects(
                    &mut frame.bytes,
                    frame.width,
                    frame.height,
                    frame.stride,
                    rects,
                );
            }
        }
        let (encoded, out_w, out_h) = encode_frame_bytes_scaled(
            &frame.bytes,
            frame.width,
            frame.height,
            frame.stride,
            frame.is_bgra,
            format,
            quality,
            max_width,
        )?;
        let rect = Rectangle {
            x: 0,
            y: 0,
            width: out_w,
            height: out_h,
        };
        Ok((encoded, rect))
    }

    async fn wait_for_frame(&self, timeout: Duration) -> Result<RawVideoFrame, RpcError> {
        let deadline = Instant::now() + timeout;
        let mut rx = self.shared.version_tx.subscribe();
        loop {
            // Mark current version as seen before inspecting slot so concurrent updates are never missed.
            rx.borrow_and_update();
            {
                let guard = self.shared.slot.lock().map_err(|_| {
                    RpcError::internal_error("PipeWire frame buffer lock poisoned")
                })?;
                if let Some(err) = &guard.error {
                    return Err(RpcError::internal_error(err.clone()));
                }
                if let Some(frame) = &guard.latest {
                    return Ok(frame.clone());
                }
            }

            let now = Instant::now();
            if now >= deadline {
                return Err(RpcError::timeout(
                    "timed out waiting for initial PipeWire ScreenCast frame",
                ));
            }
            match tokio::time::timeout(deadline - now, rx.changed()).await {
                Ok(Ok(())) => continue,
                Ok(Err(_)) => {
                    return Err(RpcError::internal_error(
                        "PipeWire frame notification channel closed",
                    ));
                }
                Err(_) => {
                    return Err(RpcError::timeout(
                        "timed out waiting for initial PipeWire ScreenCast frame",
                    ));
                }
            }
        }
    }
}

impl Drop for PipeWireStreamHandle {
    fn drop(&mut self) {
        if let Some(stop_tx) = self.stop_tx.take() {
            let _ = stop_tx.send(());
        }
        if let Some(handle) = self.join.take() {
            if handle.thread().id() != std::thread::current().id() {
                let _ = handle.join();
            }
        }
    }
}

struct StreamCallbackState {
    format: VideoInfoRaw,
    shared: Arc<SharedFrameState>,
}

fn build_format_pod() -> Result<Vec<u8>, String> {
    let obj = object!(
        SpaTypes::ObjectParamFormat,
        ParamType::EnumFormat,
        property!(FormatProperties::MediaType, Id, MediaType::Video),
        property!(FormatProperties::MediaSubtype, Id, MediaSubtype::Raw),
        property!(
            FormatProperties::VideoFormat,
            Choice,
            Enum,
            Id,
            VideoFormat::BGRA,
            VideoFormat::BGRA,
            VideoFormat::BGRx,
            VideoFormat::RGBA,
            VideoFormat::RGBx,
        ),
        property!(
            FormatProperties::VideoSize,
            Choice,
            Range,
            Rectangle,
            SpaRectangle {
                width: 1920,
                height: 1080,
            },
            SpaRectangle {
                width: 1,
                height: 1,
            },
            SpaRectangle {
                width: 8192,
                height: 8192,
            }
        ),
        property!(
            FormatProperties::VideoFramerate,
            Choice,
            Range,
            Fraction,
            Fraction { num: 30, denom: 1 },
            Fraction { num: 0, denom: 1 },
            Fraction {
                num: 240,
                denom: 1,
            }
        ),
    );

    PodSerializer::serialize(std::io::Cursor::new(Vec::new()), &Value::Object(obj))
        .map(|(cursor, _)| cursor.into_inner())
        .map_err(|err| format!("failed to serialize PipeWire format pod: {err:?}"))
}

fn run_pipewire_loop(
    fd: OwnedFd,
    node_id: u32,
    stop_rx: pw::channel::Receiver<()>,
    shared: &Arc<SharedFrameState>,
) -> Result<(), String> {
    pw::init();

    let mainloop = pw::main_loop::MainLoopRc::new(None)
        .map_err(|err| format!("PipeWire MainLoop creation failed: {err}"))?;
    let _stop_attached = stop_rx.attach(mainloop.loop_(), {
        let mainloop = mainloop.clone();
        move |_| mainloop.quit()
    });

    let context = pw::context::ContextBox::new(mainloop.loop_(), None)
        .map_err(|err| format!("PipeWire Context creation failed: {err}"))?;
    let core = context
        .connect_fd(fd, None)
        .map_err(|err| format!("PipeWire connect_fd failed: {err}"))?;

    let stream = pw::stream::StreamBox::new(
        &core,
        "danzz-screencast",
        pw::properties::properties! {
            *pw::keys::MEDIA_TYPE => "Video",
            *pw::keys::MEDIA_CATEGORY => "Capture",
            *pw::keys::MEDIA_ROLE => "Screen",
        },
    )
    .map_err(|err| format!("PipeWire Stream creation failed: {err}"))?;

    let state = StreamCallbackState {
        format: VideoInfoRaw::default(),
        shared: Arc::clone(shared),
    };

    let _listener = stream
        .add_local_listener_with_user_data(state)
        .state_changed({
            let mainloop = mainloop.clone();
            move |_, user_data, _old, new| {
                if let StreamState::Error(msg) = new {
                    user_data
                        .shared
                        .set_error(format!("PipeWire stream error: {msg}"));
                    mainloop.quit();
                }
            }
        })
        .param_changed(|_, user_data, id, param| {
            let Some(param) = param else {
                return;
            };
            if id != ParamType::Format.as_raw() {
                return;
            }
            let Ok((media_type, media_subtype)) = parse_format(param) else {
                return;
            };
            if media_type != MediaType::Video || media_subtype != MediaSubtype::Raw {
                return;
            }
            let _ = user_data.format.parse(param);
        })
        .process(|stream, user_data| {
            let Some(mut buffer) = stream.dequeue_buffer() else {
                return;
            };
            let format = user_data.format.format();
            let size = user_data.format.size();
            if size.width == 0 || size.height == 0 {
                return;
            }
            let (is_bgra, opaque_alpha) = match format {
                VideoFormat::BGRA => (true, false),
                VideoFormat::BGRx => (true, true),
                VideoFormat::RGBA => (false, false),
                VideoFormat::RGBx => (false, true),
                _ => return,
            };

            let datas = buffer.datas_mut();
            if datas.is_empty() {
                return;
            }
            let data = &mut datas[0];
            let chunk = data.chunk();
            if chunk.flags().contains(ChunkFlags::CORRUPTED) {
                return;
            }
            let offset = chunk.offset() as usize;
            let len = chunk.size() as usize;
            let raw_stride = chunk.stride();
            let stride = if raw_stride > 0 {
                raw_stride as u32
            } else {
                size.width.saturating_mul(4)
            };
            if len == 0 {
                return;
            }
            let Some(mapped) = data.data() else {
                return;
            };
            let Some(end) = offset.checked_add(len) else {
                return;
            };
            if end > mapped.len() {
                return;
            }

            let mut frame_bytes = mapped[offset..end].to_vec();
            if opaque_alpha {
                // BGRx/RGBx leave the fourth byte undefined, so force opaque alpha for PNG output.
                for y in 0..size.height as usize {
                    let row_start = y * stride as usize;
                    let row_end = row_start + (size.width as usize) * 4;
                    if row_end <= frame_bytes.len() {
                        for px in frame_bytes[row_start..row_end].chunks_exact_mut(4) {
                            px[3] = 0xFF;
                        }
                    }
                }
            }

            let seq = user_data.shared.seq.fetch_add(1, Ordering::Relaxed) + 1;
            user_data.shared.push_frame(RawVideoFrame {
                bytes: frame_bytes,
                width: size.width,
                height: size.height,
                stride,
                is_bgra,
                seq,
            });
        })
        .register()
        .map_err(|err| format!("PipeWire listener registration failed: {err}"))?;

    let pod_bytes = build_format_pod()?;
    let pod = Pod::from_bytes(&pod_bytes)
        .ok_or_else(|| "failed to build PipeWire SPA format Pod".to_string())?;
    let mut params = [pod];

    stream
        .connect(
            Direction::Input,
            Some(node_id),
            StreamFlags::AUTOCONNECT | StreamFlags::MAP_BUFFERS,
            &mut params,
        )
        .map_err(|err| format!("PipeWire stream connect failed: {err}"))?;

    mainloop.run();
    Ok(())
}
