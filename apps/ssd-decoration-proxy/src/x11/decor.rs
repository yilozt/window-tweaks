//! Headless EGL/GLES2 decoration renderer for X11/XWayland windows.
//!
//! The proxy renders only the window shadow and inner outline into an
//! offscreen texture. The texture is read back only when the decoration state
//! or geometry changes; client content never passes through this renderer.
//! EGL initialization is lazy so a machine without a usable EGL driver keeps
//! the helper running and the extension falls back to its existing Shell
//! effect.

use std::{
    collections::HashMap,
    ffi::{CString, c_char, c_void},
    ptr,
    sync::LazyLock,
};

use cosmic_text::{
    Align, Attrs, Buffer, Color as TextColor, Ellipsize, EllipsizeHeightLimit, Family, FontSystem,
    Metrics, Shaping, SwashCache, Weight, Wrap,
};

use crate::{debugln, x11::corner_shape::CornerStyle};

const RTLD_NOW: i32 = 2;
const RTLD_LOCAL: i32 = 0;

#[cfg(not(target_env = "musl"))]
unsafe extern "C" {
    fn dlopen(filename: *const c_char, flags: i32) -> *mut c_void;
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
}

// Static musl binaries have no dynamic loader; runtime library loading is
// unavailable and the renderer falls back to the Shell effect.
#[cfg(target_env = "musl")]
unsafe fn dlopen(_filename: *const c_char, _flags: i32) -> *mut c_void {
    ptr::null_mut()
}

#[cfg(target_env = "musl")]
unsafe fn dlsym(_handle: *mut c_void, _symbol: *const c_char) -> *mut c_void {
    ptr::null_mut()
}

trait MissingApiValue {
    fn missing() -> Self;
}

impl MissingApiValue for () {
    fn missing() {}
}

impl MissingApiValue for u8 {
    fn missing() -> Self {
        0
    }
}

impl MissingApiValue for i32 {
    fn missing() -> Self {
        0
    }
}

impl MissingApiValue for u32 {
    fn missing() -> Self {
        0
    }
}

impl<T> MissingApiValue for *mut T {
    fn missing() -> Self {
        ptr::null_mut()
    }
}

impl<T> MissingApiValue for *const T {
    fn missing() -> Self {
        ptr::null()
    }
}

fn load_runtime_library(names: &[&str]) -> Option<*mut c_void> {
    for name in names {
        let Ok(name) = CString::new(*name) else {
            continue;
        };
        let handle = unsafe { dlopen(name.as_ptr(), RTLD_NOW | RTLD_LOCAL) };
        if !handle.is_null() {
            return Some(handle);
        }
    }
    None
}

macro_rules! missing_api_value {
    () => {
        ()
    };
    ($ty:ty) => {
        <$ty as MissingApiValue>::missing()
    };
}

macro_rules! runtime_library {
    (
        $api:ident,
        $loader:ident,
        [$($library:expr),+ $(,)?];
        $(
            fn $name:ident($($arg:ident: $ty:ty),* $(,)?) $(-> $ret:ty)?;
        )+
    ) => {
        #[allow(non_snake_case)]
        struct $api {
            $(
                $name: unsafe extern "C" fn($($ty),*) $(-> $ret)?,
            )+
        }

        fn $loader() -> Option<&'static $api> {
            static API: LazyLock<Option<$api>> = LazyLock::new(|| unsafe {
                let handle = load_runtime_library(&[$($library),+])?;
                let mut symbols = [$(stringify!($name)),+].into_iter();
                Some($api {
                    $(
                        $name: {
                            let symbol = symbols.next()?;
                            let name = CString::new(symbol).ok()?;
                            let pointer = dlsym(handle, name.as_ptr());
                            if pointer.is_null() {
                                return None;
                            }
                            std::mem::transmute::<
                                *mut c_void,
                                unsafe extern "C" fn($($ty),*) $(-> $ret)?,
                            >(pointer)
                        },
                    )+
                })
            });
            API.as_ref()
        }

        $(
            #[allow(non_snake_case, clippy::too_many_arguments)]
            unsafe fn $name($($arg: $ty),*) $(-> $ret)? {
                unsafe {
                    match $loader() {
                        Some(api) => (api.$name)($($arg),*),
                        None => missing_api_value!($($ret)?),
                    }
                }
            }
        )+
    };
}

pub(crate) const MAX_TITLE_BYTES: usize = 1024;
pub(crate) const MIN_TITLE_FONT_SIZE: f32 = 4.0;
pub(crate) const MAX_TITLE_FONT_SIZE: f32 = 128.0;
pub(crate) const MAX_TITLE_RECT: f32 = 8192.0;
pub(crate) const MAX_BUTTONS: usize = 3;

type EGLDisplay = *mut c_void;
type EGLConfig = *mut c_void;
type EGLSurface = *mut c_void;
type EGLContext = *mut c_void;
type EGLint = i32;
type EGLBoolean = u32;
type EGLenum = u32;

const EGL_NO_CONTEXT: EGLContext = ptr::null_mut();
const EGL_NO_SURFACE: EGLSurface = ptr::null_mut();
const EGL_NONE: EGLint = 0x3038;
const EGL_PLATFORM_SURFACELESS_MESA: EGLenum = 0x31DD;
const EGL_SURFACE_TYPE: EGLint = 0x3033;
const EGL_PBUFFER_BIT: EGLint = 0x0001;
const EGL_RENDERABLE_TYPE: EGLint = 0x3040;
const EGL_OPENGL_ES2_BIT: EGLint = 0x0004;
const EGL_RED_SIZE: EGLint = 0x3024;
const EGL_GREEN_SIZE: EGLint = 0x3023;
const EGL_BLUE_SIZE: EGLint = 0x3022;
const EGL_ALPHA_SIZE: EGLint = 0x3021;
const EGL_OPENGL_ES_API: EGLenum = 0x30A0;
const EGL_CONTEXT_CLIENT_VERSION: EGLint = 0x3098;
const EGL_WIDTH: EGLint = 0x3057;
const EGL_HEIGHT: EGLint = 0x3056;

runtime_library!(
    EglApi,
    egl_api,
    ["libEGL.so.1", "libEGL.so"];
    fn eglGetPlatformDisplay(
        platform: EGLenum,
        native: *mut c_void,
        attrib: *const EGLint,
    ) -> EGLDisplay;
    fn eglGetDisplay(native: *mut c_void) -> EGLDisplay;
    fn eglInitialize(display: EGLDisplay, major: *mut EGLint, minor: *mut EGLint) -> EGLBoolean;
    fn eglChooseConfig(
        display: EGLDisplay,
        attrib: *const EGLint,
        config: *mut EGLConfig,
        config_size: EGLint,
        num: *mut EGLint,
    ) -> EGLBoolean;
    fn eglBindAPI(api: EGLenum) -> EGLBoolean;
    fn eglCreateContext(
        display: EGLDisplay,
        config: EGLConfig,
        share: EGLContext,
        attrib: *const EGLint,
    ) -> EGLContext;
    fn eglCreatePbufferSurface(
        display: EGLDisplay,
        config: EGLConfig,
        attrib: *const EGLint,
    ) -> EGLSurface;
    fn eglMakeCurrent(
        display: EGLDisplay,
        draw: EGLSurface,
        read: EGLSurface,
        context: EGLContext,
    ) -> EGLBoolean;
    fn eglDestroySurface(display: EGLDisplay, surface: EGLSurface) -> EGLBoolean;
    fn eglDestroyContext(display: EGLDisplay, context: EGLContext) -> EGLBoolean;
    fn eglTerminate(display: EGLDisplay) -> EGLBoolean;
    fn eglGetError() -> EGLint;
);

type GLenum = u32;
type GLint = i32;
type GLuint = u32;
type GLsizei = i32;
type GLboolean = u8;

const GL_FRAGMENT_SHADER: GLenum = 0x8B30;
const GL_VERTEX_SHADER: GLenum = 0x8B31;
const GL_COMPILE_STATUS: GLenum = 0x8B81;
const GL_LINK_STATUS: GLenum = 0x8B82;
const GL_INFO_LOG_LENGTH: GLenum = 0x8B84;
const GL_TEXTURE_2D: GLenum = 0x0DE1;
const GL_TEXTURE0: GLenum = 0x84C0;
const GL_RGBA: GLenum = 0x1908;
const GL_UNSIGNED_BYTE: GLenum = 0x1401;
const GL_TEXTURE_MIN_FILTER: GLenum = 0x2801;
const GL_TEXTURE_MAG_FILTER: GLenum = 0x2800;
const GL_TEXTURE_WRAP_S: GLenum = 0x2802;
const GL_TEXTURE_WRAP_T: GLenum = 0x2803;
const GL_NEAREST: GLenum = 0x2600;
const GL_LINEAR: GLenum = 0x2601;
const GL_CLAMP_TO_EDGE: GLenum = 0x812F;
const GL_FRAMEBUFFER: GLenum = 0x8D40;
const GL_COLOR_ATTACHMENT0: GLenum = 0x8CE0;
const GL_FRAMEBUFFER_COMPLETE: GLenum = 0x8CD5;
const GL_ARRAY_BUFFER: GLenum = 0x8892;
const GL_STATIC_DRAW: GLenum = 0x88E4;
const GL_FLOAT: GLenum = 0x1406;
const GL_TRIANGLE_STRIP: GLenum = 0x0005;
const GL_PACK_ALIGNMENT: GLenum = 0x0D05;
const GL_MAX_TEXTURE_SIZE: GLenum = 0x0D33;
const GL_COLOR_BUFFER_BIT: GLenum = 0x00004000;
const GL_DEPTH_TEST: GLenum = 0x0B71;
const GL_BLEND: GLenum = 0x0BE2;
const GL_ONE: GLenum = 1;
const GL_ONE_MINUS_SRC_ALPHA: GLenum = 0x0303;
const GL_NO_ERROR: GLenum = 0;

runtime_library!(
    GlesApi,
    gles_api,
    ["libGLESv2.so.2", "libGLESv2.so"];
    fn glGetError() -> GLenum;
    fn glGetString(name: GLenum) -> *const u8;
    fn glGetIntegerv(pname: GLenum, data: *mut GLint);
    fn glCreateShader(shader_type: GLenum) -> GLuint;
    fn glShaderSource(
        shader: GLuint,
        count: GLsizei,
        string: *const *const u8,
        length: *const GLint,
    );
    fn glCompileShader(shader: GLuint);
    fn glGetShaderiv(shader: GLuint, pname: GLenum, params: *mut GLint);
    fn glGetShaderInfoLog(
        shader: GLuint,
        buf_size: GLsizei,
        length: *mut GLsizei,
        info_log: *mut u8,
    );
    fn glDeleteShader(shader: GLuint);
    fn glCreateProgram() -> GLuint;
    fn glAttachShader(program: GLuint, shader: GLuint);
    fn glBindAttribLocation(program: GLuint, index: GLuint, name: *const u8);
    fn glLinkProgram(program: GLuint);
    fn glGetProgramiv(program: GLuint, pname: GLenum, params: *mut GLint);
    fn glGetProgramInfoLog(
        program: GLuint,
        buf_size: GLsizei,
        length: *mut GLsizei,
        info_log: *mut u8,
    );
    fn glDeleteProgram(program: GLuint);
    fn glUseProgram(program: GLuint);
    fn glGetUniformLocation(program: GLuint, name: *const u8) -> GLint;
    fn glUniform1f(location: GLint, v0: f32);
    fn glUniform1i(location: GLint, v0: i32);
    fn glUniform2f(location: GLint, v0: f32, v1: f32);
    fn glUniform4f(location: GLint, v0: f32, v1: f32, v2: f32, v3: f32);
    fn glUniform4fv(location: GLint, count: GLsizei, value: *const f32);
    fn glGenFramebuffers(n: GLsizei, framebuffers: *mut GLuint);
    fn glDeleteFramebuffers(n: GLsizei, framebuffers: *const GLuint);
    fn glBindFramebuffer(target: GLenum, framebuffer: GLuint);
    fn glFramebufferTexture2D(
        target: GLenum,
        attachment: GLenum,
        textarget: GLenum,
        texture: GLuint,
        level: GLint,
    );
    fn glCheckFramebufferStatus(target: GLenum) -> GLenum;
    fn glGenTextures(n: GLsizei, textures: *mut GLuint);
    fn glDeleteTextures(n: GLsizei, textures: *const GLuint);
    fn glBindTexture(target: GLenum, texture: GLuint);
    fn glActiveTexture(texture: GLenum);
    fn glTexImage2D(
        target: GLenum,
        level: GLint,
        internalformat: GLint,
        width: GLsizei,
        height: GLsizei,
        border: GLint,
        format: GLenum,
        type_: GLenum,
        pixels: *const c_void,
    );
    fn glTexParameteri(target: GLenum, pname: GLenum, param: GLint);
    fn glViewport(x: GLint, y: GLint, width: GLsizei, height: GLsizei);
    fn glClearColor(red: f32, green: f32, blue: f32, alpha: f32);
    fn glClear(mask: GLuint);
    fn glDisable(cap: GLenum);
    fn glEnable(cap: GLenum);
    fn glBlendFunc(sfactor: GLenum, dfactor: GLenum);
    fn glPixelStorei(pname: GLenum, param: GLint);
    fn glGenBuffers(n: GLsizei, buffers: *mut GLuint);
    fn glDeleteBuffers(n: GLsizei, buffers: *const GLuint);
    fn glBindBuffer(target: GLenum, buffer: GLuint);
    fn glBufferData(target: GLenum, size: isize, data: *const c_void, usage: GLenum);
    fn glEnableVertexAttribArray(index: GLuint);
    fn glVertexAttribPointer(
        index: GLuint,
        size: GLint,
        type_: GLenum,
        normalized: GLboolean,
        stride: GLsizei,
        pointer: *const c_void,
    );
    fn glDrawArrays(mode: GLenum, first: GLint, count: GLsizei);
    fn glReadPixels(
        x: GLint,
        y: GLint,
        width: GLsizei,
        height: GLsizei,
        format: GLenum,
        type_: GLenum,
        pixels: *mut c_void,
    );
    fn glFinish();
);

#[derive(Clone, Copy, Debug)]
pub(crate) struct DecorLayer {
    pub(crate) shape: [f32; 4],
    pub(crate) color: [f32; 4],
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct TitlebarSpec {
    pub(crate) height: f32,
    pub(crate) fill: [f32; 4],
    pub(crate) separator: [f32; 4],
    pub(crate) separator_height: f32,
}

#[derive(Clone, Debug)]
pub(crate) struct TitleTextSpec {
    pub(crate) x: f32,
    pub(crate) y: f32,
    pub(crate) width: f32,
    pub(crate) height: f32,
    pub(crate) color: [f32; 4],
    pub(crate) font_size: f32,
    pub(crate) font_weight: u16,
    pub(crate) title: String,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct ButtonSpec {
    pub(crate) glyph: u8,
    pub(crate) state: u8,
    pub(crate) x: f32,
    pub(crate) y: f32,
    pub(crate) width: f32,
    pub(crate) height: f32,
    pub(crate) circle: [f32; 4],
    pub(crate) glyph_color: [f32; 4],
}

#[derive(Clone, Debug)]
pub(crate) struct DecorRequest {
    pub(crate) xid: u32,
    pub(crate) actor_size: [f32; 2],
    pub(crate) window_offset: [f32; 2],
    pub(crate) window_size: [f32; 2],
    pub(crate) radii: [f32; 4],
    pub(crate) style: CornerStyle,
    pub(crate) texel_scale: f32,
    pub(crate) outline_color: [f32; 4],
    pub(crate) outline_width: f32,
    pub(crate) shadow_opacity: f32,
    pub(crate) layers: Vec<DecorLayer>,
    pub(crate) titlebar: Option<TitlebarSpec>,
    pub(crate) title_text: Option<TitleTextSpec>,
    pub(crate) buttons: Vec<ButtonSpec>,
}

#[derive(Clone)]
pub(crate) struct DecorTexture {
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) pixels: Vec<u8>,
    pub(crate) text_rendered: bool,
    pub(crate) buttons_rendered: bool,
    pub(crate) button_mask: u8,
}

#[derive(Clone)]
pub(crate) struct ClientPixels {
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) pixels: Vec<u8>,
}

struct EglState {
    display: EGLDisplay,
    surface: EGLSurface,
    context: EGLContext,
}

impl Drop for EglState {
    fn drop(&mut self) {
        if self.display.is_null() {
            return;
        }
        unsafe {
            eglMakeCurrent(self.display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
            if !self.surface.is_null() {
                eglDestroySurface(self.display, self.surface);
            }
            if !self.context.is_null() {
                eglDestroyContext(self.display, self.context);
            }
            eglTerminate(self.display);
        }
    }
}

struct RenderTarget {
    fbo: GLuint,
    texture: GLuint,
    size: (i32, i32),
}

impl RenderTarget {
    fn ensure(&mut self, width: i32, height: i32) -> Result<(), String> {
        if self.size == (width, height) && self.fbo != 0 && self.texture != 0 {
            return Ok(());
        }
        unsafe {
            if self.fbo != 0 {
                glDeleteFramebuffers(1, &self.fbo);
                self.fbo = 0;
            }
            if self.texture != 0 {
                glDeleteTextures(1, &self.texture);
                self.texture = 0;
            }
            glGenTextures(1, &mut self.texture);
            glBindTexture(GL_TEXTURE_2D, self.texture);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST as i32);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST as i32);
            glTexImage2D(
                GL_TEXTURE_2D,
                0,
                GL_RGBA as i32,
                width,
                height,
                0,
                GL_RGBA,
                GL_UNSIGNED_BYTE,
                ptr::null(),
            );
            glGenFramebuffers(1, &mut self.fbo);
            glBindFramebuffer(GL_FRAMEBUFFER, self.fbo);
            glFramebufferTexture2D(
                GL_FRAMEBUFFER,
                GL_COLOR_ATTACHMENT0,
                GL_TEXTURE_2D,
                self.texture,
                0,
            );
            let status = glCheckFramebufferStatus(GL_FRAMEBUFFER);
            if status != GL_FRAMEBUFFER_COMPLETE {
                return Err(format!("decor framebuffer incomplete (0x{status:x})"));
            }
            self.size = (width, height);
        }
        Ok(())
    }

    fn read_flipped(&self, width: u32, height: u32) -> Result<DecorTexture, String> {
        unsafe {
            glFinish();
            let mut pixels = vec![0u8; (width * height * 4) as usize];
            glReadPixels(
                0,
                0,
                width as i32,
                height as i32,
                GL_RGBA,
                GL_UNSIGNED_BYTE,
                pixels.as_mut_ptr().cast(),
            );
            let error = glGetError();
            if error != GL_NO_ERROR {
                return Err(format!("decor GL error 0x{error:x}"));
            }
            let row = (width * 4) as usize;
            let mut flipped = vec![0u8; pixels.len()];
            for y in 0..height as usize {
                let src = (height as usize - 1 - y) * row;
                let dst = y * row;
                flipped[dst..dst + row].copy_from_slice(&pixels[src..src + row]);
            }
            Ok(DecorTexture {
                width,
                height,
                pixels: flipped,
                text_rendered: false,
                buttons_rendered: false,
                button_mask: 0,
            })
        }
    }

    fn destroy(&mut self) {
        unsafe {
            if self.fbo != 0 {
                glDeleteFramebuffers(1, &self.fbo);
                self.fbo = 0;
            }
            if self.texture != 0 {
                glDeleteTextures(1, &self.texture);
                self.texture = 0;
            }
        }
    }
}

pub(crate) struct DecorRenderer {
    _egl: EglState,
    programs: HashMap<CornerStyle, GLuint>,
    titlebar_programs: HashMap<CornerStyle, GLuint>,
    corner_programs: HashMap<CornerStyle, GLuint>,
    target: RenderTarget,
    titlebar_target: RenderTarget,
    corner_target: RenderTarget,
    corner_source_texture: GLuint,
    quad: GLuint,
    max_texture_size: i32,
    font_system: Option<FontSystem>,
    swash_cache: SwashCache,
    text_program: Option<GLuint>,
    text_program_failed: bool,
    text_failure_logged: bool,
    text_texture: GLuint,
}

impl DecorRenderer {
    pub(crate) fn new() -> Result<Self, String> {
        if egl_api().is_none() || gles_api().is_none() {
            return Err("EGL/GLES libraries are unavailable".into());
        }
        unsafe {
            let mut display =
                eglGetPlatformDisplay(EGL_PLATFORM_SURFACELESS_MESA, ptr::null_mut(), ptr::null());
            if display.is_null() {
                display = eglGetDisplay(ptr::null_mut());
            }
            if display.is_null() {
                return Err(format!("EGL has no display (0x{:x})", eglGetError()));
            }
            let mut major = 0;
            let mut minor = 0;
            if eglInitialize(display, &mut major, &mut minor) == 0 {
                return Err(format!("eglInitialize failed (0x{:x})", eglGetError()));
            }
            let config_attribs = [
                EGL_SURFACE_TYPE,
                EGL_PBUFFER_BIT,
                EGL_RENDERABLE_TYPE,
                EGL_OPENGL_ES2_BIT,
                EGL_RED_SIZE,
                8,
                EGL_GREEN_SIZE,
                8,
                EGL_BLUE_SIZE,
                8,
                EGL_ALPHA_SIZE,
                8,
                EGL_NONE,
            ];
            let mut config: EGLConfig = ptr::null_mut();
            let mut num_config = 0;
            if eglChooseConfig(
                display,
                config_attribs.as_ptr(),
                &mut config,
                1,
                &mut num_config,
            ) == 0
                || num_config < 1
                || config.is_null()
            {
                return Err(format!("eglChooseConfig failed (0x{:x})", eglGetError()));
            }
            if eglBindAPI(EGL_OPENGL_ES_API) == 0 {
                return Err(format!("eglBindAPI failed (0x{:x})", eglGetError()));
            }
            let context_attribs = [EGL_CONTEXT_CLIENT_VERSION, 2, EGL_NONE];
            let context =
                eglCreateContext(display, config, EGL_NO_CONTEXT, context_attribs.as_ptr());
            if context.is_null() {
                return Err(format!("eglCreateContext failed (0x{:x})", eglGetError()));
            }
            let mut surface = EGL_NO_SURFACE;
            if eglMakeCurrent(display, EGL_NO_SURFACE, EGL_NO_SURFACE, context) == 0 {
                let pbuffer_attribs = [EGL_WIDTH, 1, EGL_HEIGHT, 1, EGL_NONE];
                surface = eglCreatePbufferSurface(display, config, pbuffer_attribs.as_ptr());
                if surface.is_null() || eglMakeCurrent(display, surface, surface, context) == 0 {
                    return Err(format!("eglMakeCurrent failed (0x{:x})", eglGetError()));
                }
            }
            let version = glGetString(0x1F02);
            if !version.is_null() {
                let version = std::ffi::CStr::from_ptr(version as *const _).to_string_lossy();
                debugln!("[decor] EGL initialized {major}.{minor} GL {version}");
            }
            let mut max_texture_size = 0;
            glGetIntegerv(GL_MAX_TEXTURE_SIZE, &mut max_texture_size);
            let mut quad = 0;
            glGenBuffers(1, &mut quad);
            let vertices: [f32; 8] = [-1.0, -1.0, 1.0, -1.0, -1.0, 1.0, 1.0, 1.0];
            glBindBuffer(GL_ARRAY_BUFFER, quad);
            glBufferData(
                GL_ARRAY_BUFFER,
                std::mem::size_of_val(&vertices) as isize,
                vertices.as_ptr().cast(),
                GL_STATIC_DRAW,
            );
            glDisable(GL_DEPTH_TEST);
            glDisable(GL_BLEND);
            glPixelStorei(GL_PACK_ALIGNMENT, 1);
            Ok(Self {
                _egl: EglState {
                    display,
                    surface,
                    context,
                },
                programs: HashMap::new(),
                titlebar_programs: HashMap::new(),
                corner_programs: HashMap::new(),
                target: RenderTarget {
                    fbo: 0,
                    texture: 0,
                    size: (0, 0),
                },
                titlebar_target: RenderTarget {
                    fbo: 0,
                    texture: 0,
                    size: (0, 0),
                },
                corner_target: RenderTarget {
                    fbo: 0,
                    texture: 0,
                    size: (0, 0),
                },
                corner_source_texture: 0,
                quad,
                max_texture_size: max_texture_size.max(256),
                font_system: None,
                swash_cache: SwashCache::new(),
                text_program: None,
                text_program_failed: false,
                text_failure_logged: false,
                text_texture: 0,
            })
        }
    }

    fn compile_program(&mut self, style: CornerStyle, titlebar: bool) -> Result<GLuint, String> {
        let cache = if titlebar {
            &mut self.titlebar_programs
        } else {
            &mut self.programs
        };
        if let Some(&program) = cache.get(&style) {
            return Ok(program);
        }
        let source = if titlebar {
            titlebar_fragment_source(style)
        } else {
            fragment_source(style)
        };
        unsafe {
            let vertex = compile_shader(GL_VERTEX_SHADER, VERTEX_SHADER)?;
            let fragment = compile_shader(GL_FRAGMENT_SHADER, &source)?;
            let program = glCreateProgram();
            glAttachShader(program, vertex);
            glAttachShader(program, fragment);
            let position = CString::new("position").unwrap();
            glBindAttribLocation(program, 0, position.as_ptr().cast());
            glLinkProgram(program);
            let mut status = 0;
            glGetProgramiv(program, GL_LINK_STATUS, &mut status);
            if status == 0 {
                let log = program_log(program);
                glDeleteProgram(program);
                glDeleteShader(vertex);
                glDeleteShader(fragment);
                return Err(format!("decor shader link failed: {log}"));
            }
            glDeleteShader(vertex);
            glDeleteShader(fragment);
            cache.insert(style, program);
            Ok(program)
        }
    }

    fn bind_quad(&self) {
        unsafe {
            glBindBuffer(GL_ARRAY_BUFFER, self.quad);
            glEnableVertexAttribArray(0);
            glVertexAttribPointer(0, 2, GL_FLOAT, 0, 0, ptr::null());
            glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
        }
    }

    fn target_size(&self, width: f32, height: f32, kind: &str) -> Result<(u32, u32), String> {
        let px_width = width.round().max(1.0);
        let px_height = height.round().max(1.0);
        if px_width > self.max_texture_size as f32 || px_height > self.max_texture_size as f32 {
            return Err(format!(
                "{kind} texture {}x{} exceeds max {}",
                px_width, px_height, self.max_texture_size
            ));
        }
        Ok((px_width as u32, px_height as u32))
    }

    pub(crate) fn render(&mut self, request: &DecorRequest) -> Result<DecorTexture, String> {
        let scale = request.texel_scale.max(0.5);
        let (width, height) = self.target_size(
            request.actor_size[0] * scale,
            request.actor_size[1] * scale,
            "decoration",
        )?;
        self.target.ensure(width as i32, height as i32)?;
        let program = self.compile_program(request.style, false)?;
        unsafe {
            glBindFramebuffer(GL_FRAMEBUFFER, self.target.fbo);
            glViewport(0, 0, width as i32, height as i32);
            glClearColor(0.0, 0.0, 0.0, 0.0);
            glClear(GL_COLOR_BUFFER_BIT);
            glUseProgram(program);
            let uniform = |name: &str| {
                let c_name = CString::new(name).unwrap();
                glGetUniformLocation(program, c_name.as_ptr().cast())
            };
            glUniform2f(
                uniform("actorSize"),
                request.actor_size[0],
                request.actor_size[1],
            );
            glUniform2f(
                uniform("windowOffset"),
                request.window_offset[0],
                request.window_offset[1],
            );
            glUniform2f(
                uniform("windowSize"),
                request.window_size[0],
                request.window_size[1],
            );
            glUniform4f(
                uniform("radii"),
                request.radii[0],
                request.radii[1],
                request.radii[2],
                request.radii[3],
            );
            glUniform1f(uniform("texelScale"), scale);
            glUniform1f(uniform("paintOpacity"), 1.0);
            glUniform1f(uniform("shadowOpacity"), request.shadow_opacity);
            glUniform4f(
                uniform("outlineColor"),
                request.outline_color[0],
                request.outline_color[1],
                request.outline_color[2],
                request.outline_color[3],
            );
            glUniform1f(uniform("outlineWidth"), request.outline_width);
            let count = request.layers.len().min(8);
            glUniform1i(uniform("layerCount"), count as i32);
            if count > 0 {
                let mut shapes = [0.0f32; 32];
                let mut colors = [0.0f32; 32];
                for (i, layer) in request.layers.iter().take(count).enumerate() {
                    shapes[i * 4..i * 4 + 4].copy_from_slice(&layer.shape);
                    colors[i * 4..i * 4 + 4].copy_from_slice(&layer.color);
                }
                glUniform4fv(uniform("shadowShape"), count as i32, shapes.as_ptr());
                glUniform4fv(uniform("shadowColor"), count as i32, colors.as_ptr());
            }
            self.bind_quad();
        }
        self.target.read_flipped(width, height)
    }

    pub(crate) fn render_client_corner(
        &mut self,
        request: &DecorRequest,
        corner: usize,
        radius: f32,
        source: &ClientPixels,
    ) -> Result<DecorTexture, String> {
        if corner >= 4
            || radius <= 0.0
            || source.width == 0
            || source.height == 0
            || source.pixels.len() != source.width as usize * source.height as usize * 4
        {
            return Err("invalid client corner texture".into());
        }
        let scale = request.texel_scale.max(0.5);
        let extent = (radius * scale).ceil().max(1.0);
        if extent > self.max_texture_size as f32 {
            return Err(format!("client corner texture {extent} exceeds max"));
        }
        let size = extent as u32;
        let program = self.compile_corner_program(request.style)?;
        self.corner_target.ensure(size as i32, size as i32)?;
        unsafe {
            if self.corner_source_texture == 0 {
                glGenTextures(1, &mut self.corner_source_texture);
            }
            glActiveTexture(GL_TEXTURE0);
            glBindTexture(GL_TEXTURE_2D, self.corner_source_texture);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR as i32);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR as i32);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE as i32);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE as i32);
            glTexImage2D(
                GL_TEXTURE_2D,
                0,
                GL_RGBA as i32,
                source.width as i32,
                source.height as i32,
                0,
                GL_RGBA,
                GL_UNSIGNED_BYTE,
                source.pixels.as_ptr().cast(),
            );
            glBindFramebuffer(GL_FRAMEBUFFER, self.corner_target.fbo);
            glViewport(0, 0, size as i32, size as i32);
            glClearColor(0.0, 0.0, 0.0, 0.0);
            glClear(GL_COLOR_BUFFER_BIT);
            glUseProgram(program);
            let uniform = |name: &str| {
                let c_name = CString::new(name).unwrap();
                glGetUniformLocation(program, c_name.as_ptr().cast())
            };
            glUniform1i(uniform("clientPixels"), 0);
            glUniform1i(uniform("cornerIndex"), corner as i32);
            glUniform1f(uniform("radius"), radius);
            glUniform1f(uniform("texelScale"), scale);
            glUniform2f(
                uniform("windowSize"),
                request.window_size[0],
                request.window_size[1],
            );
            glUniform2f(uniform("targetSize"), size as f32, size as f32);
            self.bind_quad();
            let error = glGetError();
            if error != GL_NO_ERROR {
                return Err(format!("client corner GL error 0x{error:x}"));
            }
        }
        self.corner_target.read_flipped(size, size)
    }

    fn compile_corner_program(&mut self, style: CornerStyle) -> Result<GLuint, String> {
        if let Some(&program) = self.corner_programs.get(&style) {
            return Ok(program);
        }
        let source = corner_fragment_source(style);
        unsafe {
            let vertex = compile_shader(GL_VERTEX_SHADER, VERTEX_SHADER)?;
            let fragment = compile_shader(GL_FRAGMENT_SHADER, &source)?;
            let program = glCreateProgram();
            glAttachShader(program, vertex);
            glAttachShader(program, fragment);
            let position = CString::new("position").unwrap();
            glBindAttribLocation(program, 0, position.as_ptr().cast());
            glLinkProgram(program);
            glDeleteShader(vertex);
            glDeleteShader(fragment);
            let mut status = 0;
            glGetProgramiv(program, GL_LINK_STATUS, &mut status);
            if status == 0 {
                let log = program_log(program);
                glDeleteProgram(program);
                return Err(format!("client corner shader link failed: {log}"));
            }
            self.corner_programs.insert(style, program);
            Ok(program)
        }
    }

    pub(crate) fn render_titlebar(
        &mut self,
        request: &DecorRequest,
        titlebar: &TitlebarSpec,
    ) -> Result<DecorTexture, String> {
        let scale = request.texel_scale.max(0.5);
        let (width, height) = self.target_size(
            request.window_size[0] * scale,
            titlebar.height * scale,
            "titlebar",
        )?;
        let width_logical = request.window_size[0];
        let height_logical = titlebar.height;
        let mut possible = [false; MAX_BUTTONS];
        let mut confirmed = [false; MAX_BUTTONS];
        let mut rects = [(0.0f32, 0.0f32, 0.0f32, 0.0f32); MAX_BUTTONS];
        for (index, button) in request.buttons.iter().take(MAX_BUTTONS).enumerate() {
            if button.width <= 0.0 || button.height <= 0.0 {
                continue;
            }
            let x0 = button.x;
            let y0 = button.y;
            let x1 = x0 + button.width;
            let y1 = y0 + button.height;
            if x0 >= width_logical || y0 >= height_logical || x1 <= 0.0 || y1 <= 0.0 {
                continue;
            }
            let has_circle = button.circle[3].clamp(0.0, 1.0) > 0.0;
            let has_glyph =
                (1..=4).contains(&button.glyph) && button.glyph_color[3].clamp(0.0, 1.0) > 0.0;
            if !has_circle && !has_glyph {
                continue;
            }
            possible[index] = true;
            rects[index] = (x0, y0, x1, y1);
            confirmed[index] = button_rect_inside_titlebar(
                request.style,
                (x0, y0, x1, y1),
                width_logical,
                height_logical,
                request.radii[0].max(0.0),
                request.radii[1].max(0.0),
            );
        }
        let mut button_mask = 0u8;
        for index in 0..MAX_BUTTONS {
            if !confirmed[index] {
                continue;
            }
            let (x0, y0, x1, y1) = rects[index];
            let overlapped = ((index + 1)..MAX_BUTTONS).any(|later| {
                if !possible[later] {
                    return false;
                }
                let (lx0, ly0, lx1, ly1) = rects[later];
                x0 < lx1 && lx0 < x1 && y0 < ly1 && ly0 < y1
            });
            if !overlapped {
                button_mask |= 1 << index;
            } else {
                confirmed[index] = false;
            }
        }
        let buttons: Vec<&ButtonSpec> = request
            .buttons
            .iter()
            .take(MAX_BUTTONS)
            .enumerate()
            .filter(|(index, _)| confirmed[*index])
            .map(|(_, button)| button)
            .collect();
        self.titlebar_target.ensure(width as i32, height as i32)?;
        let program = self.compile_program(request.style, true)?;
        unsafe {
            glBindFramebuffer(GL_FRAMEBUFFER, self.titlebar_target.fbo);
            glViewport(0, 0, width as i32, height as i32);
            glClearColor(0.0, 0.0, 0.0, 0.0);
            glClear(GL_COLOR_BUFFER_BIT);
            glUseProgram(program);
            let uniform = |name: &str| {
                let c_name = CString::new(name).unwrap();
                glGetUniformLocation(program, c_name.as_ptr().cast())
            };
            glUniform2f(
                uniform("titlebarSize"),
                request.window_size[0],
                titlebar.height,
            );
            glUniform4f(
                uniform("radii"),
                request.radii[0],
                request.radii[1],
                0.0,
                0.0,
            );
            glUniform1f(uniform("texelScale"), scale);
            glUniform4f(
                uniform("fillColor"),
                titlebar.fill[0],
                titlebar.fill[1],
                titlebar.fill[2],
                titlebar.fill[3],
            );
            glUniform4f(
                uniform("separatorColor"),
                titlebar.separator[0],
                titlebar.separator[1],
                titlebar.separator[2],
                titlebar.separator[3],
            );
            glUniform1f(uniform("separatorHeight"), titlebar.separator_height);
            glUniform1i(uniform("buttonCount"), buttons.len() as i32);
            if !buttons.is_empty() {
                let mut button_rects = [0.0f32; 12];
                let mut circles = [0.0f32; 12];
                let mut glyph_colors = [0.0f32; 12];
                let mut meta = [0.0f32; 12];
                for (index, button) in buttons.iter().enumerate() {
                    let base = index * 4;
                    button_rects[base..base + 4].copy_from_slice(&[
                        button.x,
                        button.y,
                        button.width,
                        button.height,
                    ]);
                    circles[base..base + 4].copy_from_slice(&button.circle);
                    glyph_colors[base..base + 4].copy_from_slice(&button.glyph_color);
                    meta[base..base + 4].copy_from_slice(&[
                        f32::from(button.glyph),
                        f32::from(button.state),
                        0.0,
                        0.0,
                    ]);
                }
                glUniform4fv(uniform("buttonRect"), 3, button_rects.as_ptr());
                glUniform4fv(uniform("buttonCircle"), 3, circles.as_ptr());
                glUniform4fv(uniform("buttonGlyphColor"), 3, glyph_colors.as_ptr());
                glUniform4fv(uniform("buttonMeta"), 3, meta.as_ptr());
            }
            self.bind_quad();
        }
        let mut text_rendered = false;
        if let Some(text) = request.title_text.as_ref() {
            text_rendered = self.composite_title_text(request, text, width, height);
        }
        let mut texture = self.titlebar_target.read_flipped(width, height)?;
        texture.text_rendered = text_rendered;
        texture.buttons_rendered = button_mask != 0;
        texture.button_mask = button_mask;
        Ok(texture)
    }

    fn note_text_failure(&mut self, reason: &str) {
        if !self.text_failure_logged {
            self.text_failure_logged = true;
            debugln!("[decor] title text unavailable: {reason}");
        }
    }

    fn ensure_text_program(&mut self) -> Option<GLuint> {
        if let Some(program) = self.text_program {
            return Some(program);
        }
        if self.text_program_failed {
            return None;
        }
        unsafe {
            let vertex = match compile_shader(GL_VERTEX_SHADER, VERTEX_SHADER) {
                Ok(shader) => shader,
                Err(error) => {
                    self.text_program_failed = true;
                    debugln!("[decor] text vertex shader failed: {error}");
                    return None;
                }
            };
            let fragment = match compile_shader(GL_FRAGMENT_SHADER, TEXT_FRAGMENT_SHADER) {
                Ok(shader) => shader,
                Err(error) => {
                    glDeleteShader(vertex);
                    self.text_program_failed = true;
                    debugln!("[decor] text fragment shader failed: {error}");
                    return None;
                }
            };
            let program = glCreateProgram();
            glAttachShader(program, vertex);
            glAttachShader(program, fragment);
            let position = CString::new("position").unwrap();
            glBindAttribLocation(program, 0, position.as_ptr().cast());
            glLinkProgram(program);
            glDeleteShader(vertex);
            glDeleteShader(fragment);
            let mut status = 0;
            glGetProgramiv(program, GL_LINK_STATUS, &mut status);
            if status == 0 {
                let log = program_log(program);
                glDeleteProgram(program);
                self.text_program_failed = true;
                debugln!("[decor] text shader link failed: {log}");
                return None;
            }
            self.text_program = Some(program);
            Some(program)
        }
    }

    fn composite_title_text(
        &mut self,
        request: &DecorRequest,
        spec: &TitleTextSpec,
        width: u32,
        height: u32,
    ) -> bool {
        if self.text_texture == 0 {
            unsafe {
                glGenTextures(1, &mut self.text_texture);
            }
            if self.text_texture == 0 {
                self.note_text_failure("no text texture");
                return false;
            }
        }
        let font_system = self.font_system.get_or_insert_with(FontSystem::new);
        let scale = request.texel_scale.max(0.5);
        let Some(layer) = rasterize_title(
            font_system,
            &mut self.swash_cache,
            spec,
            scale,
            width,
            height,
        ) else {
            self.note_text_failure("no glyphs rendered");
            return false;
        };
        let Some(program) = self.ensure_text_program() else {
            return false;
        };
        unsafe {
            glBindTexture(GL_TEXTURE_2D, self.text_texture);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST as i32);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST as i32);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE as i32);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE as i32);
            glTexImage2D(
                GL_TEXTURE_2D,
                0,
                GL_RGBA as i32,
                width as i32,
                height as i32,
                0,
                GL_RGBA,
                GL_UNSIGNED_BYTE,
                layer.as_ptr().cast(),
            );
            glUseProgram(program);
            let uniform = |name: &str| {
                let c_name = CString::new(name).unwrap();
                glGetUniformLocation(program, c_name.as_ptr().cast())
            };
            glUniform1i(uniform("textTexture"), 0);
            glUniform2f(uniform("textSize"), width as f32, height as f32);
            glEnable(GL_BLEND);
            glBlendFunc(GL_ONE, GL_ONE_MINUS_SRC_ALPHA);
            self.bind_quad();
            glDisable(GL_BLEND);
        }
        true
    }
}

fn cosmic_weight(weight: u16) -> Weight {
    match weight {
        100 => Weight::THIN,
        200 => Weight::EXTRA_LIGHT,
        300 => Weight::LIGHT,
        400 => Weight::NORMAL,
        500 => Weight::MEDIUM,
        600 => Weight::SEMIBOLD,
        700 => Weight::BOLD,
        800 => Weight::EXTRA_BOLD,
        900 => Weight::BLACK,
        other => Weight(other.clamp(100, 900)),
    }
}

fn rasterize_title(
    font_system: &mut FontSystem,
    swash: &mut SwashCache,
    spec: &TitleTextSpec,
    scale: f32,
    width: u32,
    height: u32,
) -> Option<Vec<u8>> {
    let alpha = spec.color[3].clamp(0.0, 1.0);
    if spec.title.is_empty()
        || spec.title.len() > MAX_TITLE_BYTES
        || spec.width <= 0.0
        || spec.height <= 0.0
        || spec.font_size <= 0.0
    {
        return None;
    }
    if alpha <= 0.0 || width == 0 || height == 0 {
        return None;
    }
    let rect_x = (spec.x * scale).clamp(0.0, width as f32);
    let rect_y = (spec.y * scale).clamp(0.0, height as f32);
    let rect_w = (spec.width * scale).min(width as f32);
    let rect_h = (spec.height * scale).min(height as f32);
    if rect_w < 1.0 || rect_h < 1.0 {
        return None;
    }
    let font_px = (spec
        .font_size
        .clamp(MIN_TITLE_FONT_SIZE, MAX_TITLE_FONT_SIZE)
        * scale)
        .max(1.0);
    let line_height = font_px * 1.2;
    let mut buffer = Buffer::new(font_system, Metrics::new(font_px, line_height));
    buffer.set_wrap(Wrap::None);
    buffer.set_ellipsize(Ellipsize::End(EllipsizeHeightLimit::Lines(1)));
    buffer.set_size(Some(rect_w), None);
    let attrs = Attrs::new()
        .family(Family::SansSerif)
        .weight(cosmic_weight(spec.font_weight));
    buffer.set_text(&spec.title, &attrs, Shaping::Advanced, Some(Align::Center));
    buffer.shape_until_scroll(font_system, false);
    let shift_x = rect_x.round() as i32;
    let shift_y = (rect_y + (rect_h - line_height) * 0.5).round() as i32;
    let channel = |value: f32| (value.clamp(0.0, 1.0) * 255.0).round() as u8;
    let base = TextColor::rgb(
        channel(spec.color[0]),
        channel(spec.color[1]),
        channel(spec.color[2]),
    );
    let clip_left = rect_x.floor().max(0.0) as i32;
    let clip_top = rect_y.floor().max(0.0) as i32;
    let clip_right = (rect_x + rect_w).ceil().min(width as f32) as i32;
    let clip_bottom = (rect_y + rect_h).ceil().min(height as f32) as i32;
    if clip_left >= clip_right || clip_top >= clip_bottom {
        return None;
    }
    let mut layer = vec![0u8; (width as usize) * (height as usize) * 4];
    let mut drew = false;
    buffer.draw(font_system, swash, base, |px, py, pw, ph, color| {
        let (red, green, blue, coverage) = color.as_rgba_tuple();
        let coverage = (coverage as f32 / 255.0) * alpha;
        if coverage <= 0.0 {
            return;
        }
        for y in py + shift_y..py + shift_y + ph as i32 {
            if y < clip_top || y >= clip_bottom {
                continue;
            }
            for x in px + shift_x..px + shift_x + pw as i32 {
                if x < clip_left || x >= clip_right {
                    continue;
                }
                let index = ((y as u32) * width + x as u32) as usize * 4;
                let dst_a = layer[index + 3] as f32 / 255.0;
                let inverse = 1.0 - coverage;
                let out_a = coverage + dst_a * inverse;
                let out_r =
                    (red as f32 / 255.0) * coverage + (layer[index] as f32 / 255.0) * inverse;
                let out_g =
                    (green as f32 / 255.0) * coverage + (layer[index + 1] as f32 / 255.0) * inverse;
                let out_b =
                    (blue as f32 / 255.0) * coverage + (layer[index + 2] as f32 / 255.0) * inverse;
                layer[index] = (out_r * 255.0).round().clamp(0.0, 255.0) as u8;
                layer[index + 1] = (out_g * 255.0).round().clamp(0.0, 255.0) as u8;
                layer[index + 2] = (out_b * 255.0).round().clamp(0.0, 255.0) as u8;
                layer[index + 3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
                drew = true;
            }
        }
    });
    drew.then_some(layer)
}

impl Drop for DecorRenderer {
    fn drop(&mut self) {
        unsafe {
            for (_, program) in self.programs.drain() {
                glDeleteProgram(program);
            }
            for (_, program) in self.titlebar_programs.drain() {
                glDeleteProgram(program);
            }
            for (_, program) in self.corner_programs.drain() {
                glDeleteProgram(program);
            }
            self.target.destroy();
            self.titlebar_target.destroy();
            self.corner_target.destroy();
            if self.quad != 0 {
                glDeleteBuffers(1, &self.quad);
            }
            if self.text_texture != 0 {
                glDeleteTextures(1, &self.text_texture);
            }
            if self.corner_source_texture != 0 {
                glDeleteTextures(1, &self.corner_source_texture);
            }
            if let Some(program) = self.text_program.take() {
                glDeleteProgram(program);
            }
        }
    }
}

unsafe fn compile_shader(kind: GLenum, source: &str) -> Result<GLuint, String> {
    let shader = unsafe { glCreateShader(kind) };
    let bytes = source.as_bytes();
    let ptr = bytes.as_ptr();
    let len = bytes.len() as GLint;
    unsafe {
        glShaderSource(shader, 1, &ptr, &len);
        glCompileShader(shader);
    }
    let mut status = 0;
    unsafe {
        glGetShaderiv(shader, GL_COMPILE_STATUS, &mut status);
    }
    if status == 0 {
        let log = unsafe { shader_log(shader) };
        unsafe { glDeleteShader(shader) };
        return Err(format!("decor shader compile failed: {log}"));
    }
    Ok(shader)
}

unsafe fn shader_log(shader: GLuint) -> String {
    unsafe {
        let mut length = 0;
        glGetShaderiv(shader, GL_INFO_LOG_LENGTH, &mut length);
        if length <= 1 {
            return String::new();
        }
        let mut buffer = vec![0u8; length as usize];
        glGetShaderInfoLog(shader, length, ptr::null_mut(), buffer.as_mut_ptr());
        String::from_utf8_lossy(&buffer[..length as usize - 1]).into_owned()
    }
}

unsafe fn program_log(program: GLuint) -> String {
    unsafe {
        let mut length = 0;
        glGetProgramiv(program, GL_INFO_LOG_LENGTH, &mut length);
        if length <= 1 {
            return String::new();
        }
        let mut buffer = vec![0u8; length as usize];
        glGetProgramInfoLog(program, length, ptr::null_mut(), buffer.as_mut_ptr());
        String::from_utf8_lossy(&buffer[..length as usize - 1]).into_owned()
    }
}

const VERTEX_SHADER: &str = r#"
attribute vec2 position;
void main() {
    gl_Position = vec4(position, 0.0, 1.0);
}
"#;

const TEXT_FRAGMENT_SHADER: &str = r#"
precision highp float;
uniform sampler2D textTexture;
uniform vec2 textSize;
void main() {
    vec2 uv = vec2(gl_FragCoord.x / textSize.x,
                   (textSize.y - gl_FragCoord.y) / textSize.y);
    gl_FragColor = texture2D(textTexture, uv);
}
"#;

fn titlebar_shape_distance(style: CornerStyle, p: [f32; 2], half: [f32; 2], r: f32) -> f32 {
    let q = [p[0].abs() - half[0] + r, p[1].abs() - half[1] + r];
    let rounded = q[0].max(q[1]).min(0.0) + q[0].max(0.0).hypot(q[1].max(0.0)) - r;
    if r <= 0.0 || q[0] <= 0.0 || q[1] <= 0.0 {
        return rounded;
    }
    let u = [q[0] / r, q[1] / r];
    match style {
        CornerStyle::Round => rounded,
        CornerStyle::Squircle => {
            let u2 = [u[0] * u[0], u[1] * u[1]];
            let u4 = [u2[0] * u2[0], u2[1] * u2[1]];
            let u6 = [u4[0] * u2[0], u4[1] * u2[1]];
            let root2 = (u4[0] + u4[1]).sqrt();
            let root4 = root2.sqrt();
            let inv_g = 1.0 / (u6[0] + u6[1]).max(1e-12).sqrt();
            r * (root4 - 1.0) * root4 * root2 * inv_g
        }
        CornerStyle::Continuous => {
            let w = [u[0] * u[0], u[1] * u[1]];
            let sym = w[0] + w[1];
            let prod = w[0] * w[1];
            let k = -0.911097 * sym + 0.595497 * prod;
            let f = sym * (sym - 1.0) + prod * k;
            let g0 = 2.0 * sym - 1.0 - 0.91109694 * prod;
            let g1 = k + 0.595497 * prod;
            let gx = u[0] * (g0 + w[1] * g1);
            let gy = u[1] * (g0 + w[0] * g1);
            r * 0.5 * f / (gx * gx + gy * gy).max(1e-12).sqrt()
        }
    }
}

fn button_rect_inside_titlebar(
    style: CornerStyle,
    rect: (f32, f32, f32, f32),
    width: f32,
    height: f32,
    top_left: f32,
    top_right: f32,
) -> bool {
    let (x0, y0, x1, y1) = rect;
    if x0 < 0.0 || y0 < 0.0 || x1 > width || y1 > height {
        return false;
    }
    let half = [width * 0.5, height * 0.5];
    for (x, y) in [(x0, y0), (x1, y0), (x0, y1), (x1, y1)] {
        let p = [x - half[0], y - half[1]];
        let radius = if p[0] < 0.0 {
            if p[1] < 0.0 { top_left } else { 0.0 }
        } else if p[1] < 0.0 {
            top_right
        } else {
            0.0
        };
        if titlebar_shape_distance(style, p, half, radius) > 0.0 {
            return false;
        }
    }
    true
}

fn corner_shape_source(style: CornerStyle) -> &'static str {
    match style {
        CornerStyle::Round => {
            r#"
float cornerDistance(vec2 p, vec2 halfSize, float r) {
    vec2 q = abs(p) - halfSize + r;
    return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}
"#
        }
        CornerStyle::Squircle => {
            r#"
float cornerDistance(vec2 p, vec2 halfSize, float r) {
    vec2 q = abs(p) - halfSize + r;
    if (r <= 0.0 || q.x <= 0.0 || q.y <= 0.0)
        return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
    vec2 u = q / r;
    vec2 u2 = u * u;
    vec2 u4 = u2 * u2;
    float sum = u4.x + u4.y;
    float root2 = sqrt(sum);
    float root4 = sqrt(root2);
    vec2 u6 = u4 * u2;
    float invG = inversesqrt(max(u6.x + u6.y, 1e-12));
    return r * (root4 - 1.0) * root4 * root2 * invG;
}
"#
        }
        CornerStyle::Continuous => {
            r#"
float cornerDistance(vec2 p, vec2 halfSize, float r) {
    vec2 q = abs(p) - halfSize + r;
    if (r <= 0.0 || q.x <= 0.0 || q.y <= 0.0)
        return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
    vec2 u = q / r;
    vec2 w = u * u;
    float sym = w.x + w.y;
    float prod = w.x * w.y;
    float k = 0.0 + (-0.911097) * sym + 0.595497 * prod;
    float f = sym * (sym - 1.0) + prod * k;
    float g0 = 2.0 * sym - 1.0 + (-0.911097) * prod;
    float g1 = k + 0.595497 * prod;
    vec2 g = vec2(u.x * (g0 + w.y * g1), u.y * (g0 + w.x * g1));
    return r * 0.5 * f * inversesqrt(max(dot(g, g), 1e-12));
}
"#
        }
    }
}

fn corner_fragment_source(style: CornerStyle) -> String {
    let shape = corner_shape_source(style);
    format!(
        r#"precision highp float;
uniform sampler2D clientPixels;
uniform vec2 targetSize;
uniform vec2 windowSize;
uniform float radius;
uniform float texelScale;
uniform int cornerIndex;
{shape}
void main() {{
    vec2 pixel = vec2(gl_FragCoord.x, targetSize.y - gl_FragCoord.y);
    if (cornerIndex == 1 || cornerIndex == 2)
        pixel.x = targetSize.x - pixel.x;
    if (cornerIndex == 2 || cornerIndex == 3)
        pixel.y = targetSize.y - pixel.y;
    vec2 halfSize = windowSize * 0.5;
    vec2 local = pixel / texelScale;
    vec2 p = vec2(
        (cornerIndex == 1 || cornerIndex == 2)
            ? halfSize.x - local.x : local.x - halfSize.x,
        (cornerIndex == 2 || cornerIndex == 3)
            ? halfSize.y - local.y : local.y - halfSize.y);
    float distance = cornerDistance(p, halfSize, radius);
    float coverage = clamp(0.5 - distance * texelScale, 0.0, 1.0);
    vec2 uv = vec2(gl_FragCoord.x / targetSize.x,
                   1.0 - gl_FragCoord.y / targetSize.y);
    gl_FragColor = texture2D(clientPixels, uv) * coverage;
}}
"#
    )
}

fn fragment_source(style: CornerStyle) -> String {
    let shape = corner_shape_source(style);
    let arc = match style {
        CornerStyle::Round => {
            r#"
        float x = qr * (1.0 - sqrt(max(1.0 - t * t, 0.0)));"#
        }
        CornerStyle::Squircle => {
            r#"
        float t2 = t * t;
        float t4 = t2 * t2;
        float x = qr * (1.0 - sqrt(sqrt(max(1.0 - t4, 0.0))));"#
        }
        CornerStyle::Continuous => {
            r#"
        float z = t * t;
        float a = 1.0 + z * (-0.911097 + 0.595497 * z);
        float b = z * (0.0 + (-0.911097) * z) - 1.0;
        float c0 = z * (z - 1.0);
        float disc = max(b * b - 4.0 * a * c0, 0.0);
        float n = max(sqrt(disc) - b, 0.0);
        float u = n * inversesqrt(max(2.0 * a * n, 1e-20));
        float x = qr * (1.0 - u);"#
        }
    };
    format!(
        r#"precision highp float;
uniform vec2 actorSize;
uniform vec2 windowOffset;
uniform vec2 windowSize;
uniform vec4 radii;
uniform float texelScale;
uniform float paintOpacity;
uniform float shadowOpacity;
uniform vec4 outlineColor;
uniform float outlineWidth;
uniform int layerCount;
uniform vec4 shadowShape[8];
uniform vec4 shadowColor[8];
const float INV_SQRT_2 = 0.7071067811865476;
const float INV_SQRT_2PI = 0.3989422804014327;

float coverage(float distance) {{ return clamp(0.5 - distance * texelScale, 0.0, 1.0); }}
float cornerRadius(vec4 corners, vec2 p) {{
    vec2 side = p.x < 0.0 ? corners.xw : corners.yz;
    return p.y < 0.0 ? side.x : side.y;
}}
{shape}
float erfApprox1(float x) {{
    float s = sign(x);
    float a = abs(x);
    x = 1.0 + (0.278393 + (0.230389 + 0.078108 * (a * a)) * a) * a;
    x *= x;
    return s - s / (x * x);
}}
float erfRange(vec2 x) {{
    vec2 values = vec2(erfApprox1(x.x), erfApprox1(x.y));
    vec2 fromTo = 0.5 - 0.5 * values;
    return fromTo.y - fromTo.x;
}}
float blurCornerInBounds(vec2 q, float qr) {{
    if (qr <= 0.0) return 0.0;
    if (min(q.x, q.y) <= -2.95 || max(q.x, q.y) - qr >= 2.95) return 0.0;
    float invQr = 1.0 / qr;
    float start = max(q.y - 3.0, 0.0);
    float step = (min(q.y + 3.0, qr) - start) / 7.0;
    float lower = 0.5 * erfApprox1(-q.x * INV_SQRT_2);
    float result = 0.0;
    for (int i = 0; i < 8; i++) {{
        float y = start + float(i) * step;
        float t = clamp((qr - y) * invQr, 0.0, 1.0);{arc}
        float upper = 0.5 * erfApprox1((x - q.x) * INV_SQRT_2);
        result -= exp(-0.5 * (q.y - y) * (q.y - y)) * INV_SQRT_2PI * (lower - upper);
    }}
    return step * result;
}}
float shadowLayer(vec2 p, vec2 halfSize, float spread, float sigma) {{
    vec2 h = halfSize + spread;
    vec4 corners = max(radii + sign(radii) * spread, 0.0);
    if (sigma == 0.0) {{
        return coverage(cornerDistance(p, h, min(cornerRadius(corners, p), min(h.x, h.y))));
    }}
    float reach = 4.0 * sigma;
    if (p.x < -h.x - reach || p.x > h.x + reach ||
        p.y < -h.y - reach || p.y > h.y + reach) return 0.0;
    float invSigma = 1.0 / sigma;
    float invScale = invSigma * INV_SQRT_2;
    float shadowX = -1.0;
    if (p.x <= -h.x + reach || p.x >= h.x - reach)
        shadowX = erfRange(vec2(-h.x - p.x, h.x - p.x) * invScale);
    float shadowY = -1.0;
    if (p.y <= -h.y + reach || p.y >= h.y - reach)
        shadowY = erfRange(vec2(-h.y - p.y, h.y - p.y) * invScale);
    float shadow = shadowX * shadowY;
    vec2 qBase = p * invSigma;
    vec2 qHalf = h * invSigma;
    if (corners.x > 0.0) shadow -= blurCornerInBounds(qBase + qHalf, corners.x * invSigma);
    if (corners.y > 0.0) shadow -= blurCornerInBounds(vec2(qHalf.x - qBase.x, qBase.y + qHalf.y), corners.y * invSigma);
    if (corners.z > 0.0) shadow -= blurCornerInBounds(qHalf - qBase, corners.z * invSigma);
    if (corners.w > 0.0) shadow -= blurCornerInBounds(vec2(qBase.x + qHalf.x, qHalf.y - qBase.y), corners.w * invSigma);
    return shadow;
}}
vec4 shadow(vec2 p, vec2 halfSize) {{
    vec4 result = vec4(0.0);
    for (int i = 0; i < 8; i++) {{
        if (i < layerCount) {{
            vec4 shape = shadowShape[i];
            vec4 color = shadowColor[i];
            float a = color.a * shadowLayer(p - shape.xy, halfSize, shape.z, shape.w);
            result = vec4(color.rgb * a, a) + result * (1.0 - a);
        }}
    }}
    return result;
}}
void main() {{
    vec2 actorPixel = vec2(gl_FragCoord.x / texelScale,
                           actorSize.y - gl_FragCoord.y / texelScale);
    vec2 p = actorPixel - windowOffset - windowSize * 0.5;
    vec2 halfSize = windowSize * 0.5;
    float r = min(cornerRadius(radii, p), min(halfSize.x, halfSize.y));
    float d = cornerDistance(p, halfSize, r);
    float inside = clamp(coverage(d), 0.0, 1.0);
    vec4 result = vec4(0.0);
    if (shadowOpacity > 0.0 && inside < 1.0) {{
        result = shadow(p, halfSize) * shadowOpacity * (1.0 - inside);
    }}
    if (outlineWidth > 0.001 && outlineColor.a > 0.0) {{
        float ring = clamp(inside - coverage(d + outlineWidth), 0.0, 1.0);
        result += vec4(outlineColor.rgb, 1.0) * (outlineColor.a * ring);
    }}
    gl_FragColor = result * paintOpacity;
}}
"#
    )
}

fn titlebar_fragment_source(style: CornerStyle) -> String {
    let shape = corner_shape_source(style);
    format!(
        r#"precision highp float;
uniform vec2 titlebarSize;
uniform vec4 radii;
uniform float texelScale;
uniform vec4 fillColor;
uniform vec4 separatorColor;
uniform float separatorHeight;
uniform int buttonCount;
uniform vec4 buttonRect[3];
uniform vec4 buttonCircle[3];
uniform vec4 buttonGlyphColor[3];
uniform vec4 buttonMeta[3];
float cornerRadius(vec4 corners, vec2 p) {{
    vec2 side = p.x < 0.0 ? corners.xw : corners.yz;
    return p.y < 0.0 ? side.x : side.y;
}}
float boxDistance(vec2 p, vec2 halfSize) {{
    vec2 q = abs(p) - halfSize;
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
}}
float roundedBoxDistance(vec2 p, vec2 halfSize, float radius) {{
    vec2 q = abs(p) - halfSize + radius;
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radius;
}}
float buttonGlyphCoverage(vec2 v, float radius, float glyph, float state) {{
    if (glyph < 0.5 || glyph > 4.5)
        return 0.0;
    float pressedScale = state > 1.5 ? 0.92 : 1.0;
    v /= pressedScale;
    float thickness = max(0.11, 1.4 / max(radius, 1.0));
    float aa = radius * texelScale;
    if (glyph < 1.5) {{
        float d = boxDistance(v, vec2(0.44, thickness * 0.5));
        return clamp(0.5 - d * aa, 0.0, 1.0);
    }}
    if (glyph < 2.5) {{
        float d = abs(boxDistance(v, vec2(0.38))) - thickness * 0.5;
        return clamp(0.5 - d * aa, 0.0, 1.0);
    }}
    if (glyph < 3.5) {{
        float d1 = abs(boxDistance(v - vec2(-0.12, 0.12), vec2(0.28))) -
            thickness * 0.5;
        float d2 = abs(boxDistance(v - vec2(0.12, -0.12), vec2(0.28))) -
            thickness * 0.5;
        return clamp(0.5 - min(d1, d2) * aa, 0.0, 1.0);
    }}
    vec2 a = vec2(-0.36, -0.36);
    vec2 b = vec2(0.36, 0.36);
    vec2 pa = v - a;
    vec2 ba = b - a;
    float h1 = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
    float d1 = length(pa - ba * h1) - thickness * 0.5;
    vec2 c = vec2(-0.36, 0.36);
    vec2 d = vec2(0.36, -0.36);
    vec2 pc = v - c;
    vec2 dc = d - c;
    float h2 = clamp(dot(pc, dc) / dot(dc, dc), 0.0, 1.0);
    float d2 = length(pc - dc * h2) - thickness * 0.5;
    return clamp(0.5 - min(d1, d2) * aa, 0.0, 1.0);
}}
vec4 buttonLayer(vec2 p) {{
    vec4 layer = vec4(0.0);
    for (int i = 0; i < 3; i++) {{
        if (i < buttonCount) {{
            vec4 rect = buttonRect[i];
            vec4 circle = buttonCircle[i];
            vec4 glyphColor = buttonGlyphColor[i];
            vec2 halfSize = rect.zw * 0.5;
            float radius = min(halfSize.x, halfSize.y);
            if (radius <= 0.0)
                continue;
            vec2 center = rect.xy + halfSize;
            vec2 offset = p - center;
            float circleDistance = roundedBoxDistance(offset, halfSize, radius);
            float circleCoverage = clamp(0.5 - circleDistance * texelScale,
                0.0, 1.0);
            float glyphCoverage = buttonGlyphCoverage(offset / radius, radius,
                buttonMeta[i].x, buttonMeta[i].y);
            vec4 circleColor = vec4(circle.rgb * circle.a, circle.a) *
                circleCoverage;
            vec4 glyph = vec4(glyphColor.rgb * glyphColor.a, glyphColor.a) *
                glyphCoverage;
            vec4 button = glyph + circleColor * (1.0 - glyph.a);
            layer = button + layer * (1.0 - button.a);
        }}
    }}
    return layer;
}}
{shape}
void main() {{
    vec2 p = vec2(gl_FragCoord.x / texelScale,
                  titlebarSize.y - gl_FragCoord.y / texelScale);
    vec2 halfSize = titlebarSize * 0.5;
    vec2 local = p - halfSize;
    float r = min(cornerRadius(radii, local), min(halfSize.x, halfSize.y));
    float d = cornerDistance(local, halfSize, r);
    float inside = clamp(0.5 - d * texelScale, 0.0, 1.0);
    vec4 result = vec4(fillColor.rgb * fillColor.a, fillColor.a) * inside;
    if (separatorHeight > 0.001 && separatorColor.a > 0.0) {{
        float sep = clamp((p.y - (titlebarSize.y - separatorHeight)) *
            texelScale + 0.5, 0.0, 1.0) * inside;
        float a = separatorColor.a * sep;
        result = vec4(separatorColor.rgb * a, a) + result * (1.0 - a);
    }}
    if (buttonCount > 0) {{
        vec4 buttons = buttonLayer(p) * inside;
        result = buttons + result * (1.0 - buttons.a);
    }}
    gl_FragColor = result;
}}
"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_shadow_and_outline_when_egl_is_available() {
        let Ok(mut renderer) = DecorRenderer::new() else {
            return;
        };
        let request = DecorRequest {
            xid: 1,
            actor_size: [64.0, 64.0],
            window_offset: [12.0, 12.0],
            window_size: [40.0, 40.0],
            radii: [8.0, 8.0, 8.0, 8.0],
            style: CornerStyle::Round,
            texel_scale: 1.0,
            outline_color: [0.0, 0.0, 0.0, 1.0],
            outline_width: 1.0,
            shadow_opacity: 1.0,
            layers: vec![DecorLayer {
                shape: [0.0, 2.0, 1.0, 3.0],
                color: [0.0, 0.0, 0.0, 0.5],
            }],
            titlebar: Some(TitlebarSpec {
                height: 20.0,
                fill: [1.0, 1.0, 1.0, 1.0],
                separator: [0.0, 0.0, 0.0, 0.5],
                separator_height: 1.0,
            }),
            title_text: None,
            buttons: vec![],
        };
        let texture = renderer.render(&request).expect("render decoration");
        assert_eq!((texture.width, texture.height), (64, 64));
        assert_eq!(texture.pixels.len(), 64 * 64 * 4);
        let alpha_at = |x: usize, y: usize| texture.pixels[(y * 64 + x) * 4 + 3];
        // The transparent interior must remain untouched; the outline and
        // shadow must contribute alpha around the rounded window.
        assert_eq!(alpha_at(32, 32), 0);
        assert!(alpha_at(11, 32) > 0);
        assert!(alpha_at(32, 9) > 0);
        let titlebar = renderer
            .render_titlebar(&request, request.titlebar.as_ref().unwrap())
            .expect("render titlebar");
        assert_eq!((titlebar.width, titlebar.height), (40, 20));
        assert!(!titlebar.text_rendered);
        let pixel = |x: usize, y: usize| {
            let index = (y * 40 + x) * 4;
            [
                titlebar.pixels[index],
                titlebar.pixels[index + 1],
                titlebar.pixels[index + 2],
                titlebar.pixels[index + 3],
            ]
        };
        assert!(pixel(20, 5)[3] > 200);
        assert!(pixel(0, 0)[3] < 16);
        assert_eq!(pixel(20, 19), [128, 128, 128, 255]);
    }

    #[test]
    fn egl_corner_clip_preserves_pixels_and_antialiases_the_edge() {
        let Ok(mut renderer) = DecorRenderer::new() else {
            return;
        };
        let request = DecorRequest {
            xid: 2,
            actor_size: [80.0, 80.0],
            window_offset: [0.0, 0.0],
            window_size: [40.0, 40.0],
            radii: [8.0; 4],
            style: CornerStyle::Round,
            texel_scale: 2.0,
            outline_color: [0.0; 4],
            outline_width: 0.0,
            shadow_opacity: 0.0,
            layers: vec![],
            titlebar: None,
            title_text: None,
            buttons: vec![],
        };
        let mut pixels = vec![0u8; 8 * 8 * 4];
        for rgba in pixels.chunks_exact_mut(4) {
            rgba.copy_from_slice(&[200, 80, 20, 255]);
        }
        let corner = renderer
            .render_client_corner(
                &request,
                0,
                8.0,
                &ClientPixels {
                    width: 8,
                    height: 8,
                    pixels,
                },
            )
            .expect("render EGL corner clip");
        assert_eq!((corner.width, corner.height), (16, 16));
        let alpha = |x: usize, y: usize| corner.pixels[(y * 16 + x) * 4 + 3];
        assert_eq!(alpha(0, 0), 0);
        assert_eq!(alpha(12, 12), 255);
        assert!((0..16).any(|y| (0..16).any(|x| (1..255).contains(&alpha(x, y)))));
    }

    #[test]
    fn renders_title_text_inside_title_rect() {
        let Ok(mut renderer) = DecorRenderer::new() else {
            return;
        };
        let request = DecorRequest {
            xid: 2,
            actor_size: [200.0, 30.0],
            window_offset: [0.0, 0.0],
            window_size: [200.0, 30.0],
            radii: [8.0, 8.0, 0.0, 0.0],
            style: CornerStyle::Round,
            texel_scale: 1.0,
            outline_color: [0.0, 0.0, 0.0, 1.0],
            outline_width: 0.0,
            shadow_opacity: 0.0,
            layers: vec![],
            titlebar: Some(TitlebarSpec {
                height: 30.0,
                fill: [1.0, 1.0, 1.0, 1.0],
                separator: [0.0, 0.0, 0.0, 0.0],
                separator_height: 0.0,
            }),
            title_text: Some(TitleTextSpec {
                x: 30.0,
                y: 4.0,
                width: 140.0,
                height: 22.0,
                color: [0.0, 0.0, 0.0, 1.0],
                font_size: 16.0,
                font_weight: 700,
                title: "Window Tweaks".to_string(),
            }),
            buttons: vec![],
        };
        let texture = renderer
            .render_titlebar(&request, request.titlebar.as_ref().unwrap())
            .expect("render titlebar with title");
        assert_eq!((texture.width, texture.height), (200, 30));
        let pixel = |x: usize, y: usize| {
            let index = (y * 200 + x) * 4;
            [
                texture.pixels[index],
                texture.pixels[index + 1],
                texture.pixels[index + 2],
                texture.pixels[index + 3],
            ]
        };
        if !texture.text_rendered {
            eprintln!("skipping title glyph pixel assertion: no matching system font");
        } else {
            let mut text_pixels = 0;
            for y in 4..26 {
                for x in 30..170 {
                    let p = pixel(x, y);
                    if p[3] == 255 && p[0] < 160 {
                        text_pixels += 1;
                    }
                }
            }
            assert!(text_pixels > 0, "expected rasterized title glyphs");
        }
        assert_eq!(pixel(195, 15), [255, 255, 255, 255]);
        assert!(pixel(0, 0)[3] < 16);
    }

    #[test]
    fn reports_when_title_text_was_not_rendered() {
        let Ok(mut renderer) = DecorRenderer::new() else {
            return;
        };
        let request = DecorRequest {
            xid: 3,
            actor_size: [100.0, 20.0],
            window_offset: [0.0, 0.0],
            window_size: [100.0, 20.0],
            radii: [0.0, 0.0, 0.0, 0.0],
            style: CornerStyle::Round,
            texel_scale: 1.0,
            outline_color: [0.0, 0.0, 0.0, 0.0],
            outline_width: 0.0,
            shadow_opacity: 0.0,
            layers: vec![],
            titlebar: Some(TitlebarSpec {
                height: 20.0,
                fill: [1.0, 1.0, 1.0, 1.0],
                separator: [0.0, 0.0, 0.0, 0.0],
                separator_height: 0.0,
            }),
            title_text: Some(TitleTextSpec {
                x: 10.0,
                y: 2.0,
                width: 80.0,
                height: 16.0,
                color: [0.0, 0.0, 0.0, 1.0],
                font_size: 14.0,
                font_weight: 600,
                title: String::new(),
            }),
            buttons: vec![],
        };
        let texture = renderer
            .render_titlebar(&request, request.titlebar.as_ref().unwrap())
            .expect("render titlebar without glyphs");
        assert!(!texture.text_rendered);
        assert_eq!(&texture.pixels[0..4], &[255, 255, 255, 255]);
    }

    #[test]
    fn scales_title_text_and_clips_it_to_the_title_rect() {
        let Ok(mut renderer) = DecorRenderer::new() else {
            return;
        };
        let request = DecorRequest {
            xid: 4,
            actor_size: [100.0, 20.0],
            window_offset: [0.0, 0.0],
            window_size: [100.0, 20.0],
            radii: [0.0, 0.0, 0.0, 0.0],
            style: CornerStyle::Round,
            texel_scale: 2.0,
            outline_color: [0.0, 0.0, 0.0, 0.0],
            outline_width: 0.0,
            shadow_opacity: 0.0,
            layers: vec![],
            titlebar: Some(TitlebarSpec {
                height: 20.0,
                fill: [1.0, 1.0, 1.0, 1.0],
                separator: [0.0, 0.0, 0.0, 0.0],
                separator_height: 0.0,
            }),
            title_text: Some(TitleTextSpec {
                x: 20.0,
                y: 4.0,
                width: 40.0,
                height: 12.0,
                color: [0.0, 0.0, 0.0, 1.0],
                font_size: 16.0,
                font_weight: 700,
                title: "WWWWWWWW".to_string(),
            }),
            buttons: vec![],
        };
        let texture = renderer
            .render_titlebar(&request, request.titlebar.as_ref().unwrap())
            .expect("render scaled titlebar");
        assert_eq!((texture.width, texture.height), (200, 40));
        let mut text_pixels = 0;
        for y in 0..40usize {
            for x in 0..200usize {
                let index = (y * 200 + x) * 4;
                let dark = texture.pixels[index] < 160;
                if dark {
                    assert!((40..120).contains(&x) && (8..32).contains(&y));
                    text_pixels += 1;
                }
            }
        }
        if !texture.text_rendered {
            eprintln!("skipping scaled title glyph assertion: no matching system font");
        } else {
            assert!(text_pixels > 0);
        }
    }

    #[test]
    fn renders_button_circles_and_glyphs() {
        let Ok(mut renderer) = DecorRenderer::new() else {
            return;
        };
        let mut request = DecorRequest {
            xid: 5,
            actor_size: [100.0, 24.0],
            window_offset: [0.0, 0.0],
            window_size: [100.0, 24.0],
            radii: [0.0, 0.0, 0.0, 0.0],
            style: CornerStyle::Round,
            texel_scale: 1.0,
            outline_color: [0.0, 0.0, 0.0, 0.0],
            outline_width: 0.0,
            shadow_opacity: 0.0,
            layers: vec![],
            titlebar: Some(TitlebarSpec {
                height: 24.0,
                fill: [1.0, 1.0, 1.0, 1.0],
                separator: [0.0, 0.0, 0.0, 0.0],
                separator_height: 0.0,
            }),
            title_text: None,
            buttons: vec![ButtonSpec {
                glyph: 4,
                state: 0,
                x: 72.0,
                y: 2.0,
                width: 20.0,
                height: 20.0,
                circle: [0.0, 0.0, 0.0, 0.25],
                glyph_color: [1.0, 0.0, 0.0, 1.0],
            }],
        };
        let texture = renderer
            .render_titlebar(&request, request.titlebar.as_ref().unwrap())
            .expect("render titlebar with buttons");
        assert!(texture.buttons_rendered);
        assert_eq!(texture.button_mask, 1);
        assert_eq!((texture.width, texture.height), (100, 24));
        let mut dark_pixels = 0;
        let mut red_pixels = 0;
        for y in 2..22 {
            for x in 72..92 {
                let index = (y * 100 + x) * 4;
                let pixel = [
                    texture.pixels[index],
                    texture.pixels[index + 1],
                    texture.pixels[index + 2],
                ];
                if pixel != [255, 255, 255] {
                    dark_pixels += 1;
                }
                if pixel[0] > 100 && pixel[1] < 120 && pixel[2] < 120 {
                    red_pixels += 1;
                }
            }
        }
        assert!(dark_pixels > 40, "expected a painted button circle");
        assert!(red_pixels > 0, "expected a painted close glyph");
        assert_eq!(&texture.pixels[0..4], &[255, 255, 255, 255]);

        request.buttons[0].state = 2;
        request.buttons[0].circle = [0.0, 0.0, 0.0, 0.8];
        let hovered = renderer
            .render_titlebar(&request, request.titlebar.as_ref().unwrap())
            .expect("render pressed button");
        assert_ne!(texture.pixels, hovered.pixels);

        request.buttons[0].circle = [0.0, 0.0, 0.0, 0.0];
        request.buttons[0].glyph_color = [0.0, 0.0, 0.0, 0.0];
        let hidden = renderer
            .render_titlebar(&request, request.titlebar.as_ref().unwrap())
            .expect("render transparent button");
        assert!(!hidden.buttons_rendered);
        assert_eq!(hidden.button_mask, 0);
    }

    #[test]
    fn renders_non_square_button_as_pill() {
        let Ok(mut renderer) = DecorRenderer::new() else {
            return;
        };
        let request = DecorRequest {
            xid: 6,
            actor_size: [100.0, 24.0],
            window_offset: [0.0, 0.0],
            window_size: [100.0, 24.0],
            radii: [0.0, 0.0, 0.0, 0.0],
            style: CornerStyle::Round,
            texel_scale: 1.0,
            outline_color: [0.0, 0.0, 0.0, 0.0],
            outline_width: 0.0,
            shadow_opacity: 0.0,
            layers: vec![],
            titlebar: Some(TitlebarSpec {
                height: 24.0,
                fill: [1.0, 1.0, 1.0, 1.0],
                separator: [0.0, 0.0, 0.0, 0.0],
                separator_height: 0.0,
            }),
            title_text: None,
            buttons: vec![ButtonSpec {
                glyph: 1,
                state: 0,
                x: 58.0,
                y: 4.0,
                width: 24.0,
                height: 16.0,
                circle: [0.0, 0.0, 0.0, 0.5],
                glyph_color: [0.0, 0.0, 0.0, 1.0],
            }],
        };
        let texture = renderer
            .render_titlebar(&request, request.titlebar.as_ref().unwrap())
            .expect("render pill button");
        assert_eq!(texture.button_mask, 1);
        let index = (12 * 100 + 59) * 4;
        assert!(texture.pixels[index] < 200);
    }

    #[test]
    fn button_mask_skips_clipped_and_overlapped_controls() {
        let Ok(mut renderer) = DecorRenderer::new() else {
            return;
        };
        let mut request = DecorRequest {
            xid: 7,
            actor_size: [100.0, 24.0],
            window_offset: [0.0, 0.0],
            window_size: [100.0, 24.0],
            radii: [12.0, 12.0, 0.0, 0.0],
            style: CornerStyle::Round,
            texel_scale: 1.0,
            outline_color: [0.0, 0.0, 0.0, 0.0],
            outline_width: 0.0,
            shadow_opacity: 0.0,
            layers: vec![],
            titlebar: Some(TitlebarSpec {
                height: 24.0,
                fill: [1.0, 1.0, 1.0, 1.0],
                separator: [0.0, 0.0, 0.0, 0.0],
                separator_height: 0.0,
            }),
            title_text: None,
            buttons: vec![
                ButtonSpec {
                    glyph: 1,
                    state: 0,
                    x: 0.0,
                    y: 0.0,
                    width: 16.0,
                    height: 16.0,
                    circle: [1.0, 0.0, 0.0, 1.0],
                    glyph_color: [1.0, 0.0, 0.0, 1.0],
                },
                ButtonSpec {
                    glyph: 0,
                    state: 0,
                    x: 40.0,
                    y: 4.0,
                    width: 16.0,
                    height: 16.0,
                    circle: [1.0, 0.0, 0.0, 1.0],
                    glyph_color: [1.0, 0.0, 0.0, 1.0],
                },
                ButtonSpec {
                    glyph: 0,
                    state: 0,
                    x: 48.0,
                    y: 4.0,
                    width: 16.0,
                    height: 16.0,
                    circle: [0.0, 1.0, 0.0, 1.0],
                    glyph_color: [0.0, 1.0, 0.0, 1.0],
                },
            ],
        };
        let texture = renderer
            .render_titlebar(&request, request.titlebar.as_ref().unwrap())
            .expect("render masked buttons");
        assert_eq!(texture.button_mask, 1 << 2);
        assert!(texture.buttons_rendered);
        let pixel = |x: usize, y: usize| {
            let index = (y * 100 + x) * 4;
            [
                texture.pixels[index],
                texture.pixels[index + 1],
                texture.pixels[index + 2],
                texture.pixels[index + 3],
            ]
        };
        assert_eq!(pixel(8, 8), [255, 255, 255, 255]);
        assert_eq!(pixel(42, 12), [255, 255, 255, 255]);
        assert_eq!(pixel(52, 12), [0, 255, 0, 255]);

        request.buttons = vec![ButtonSpec {
            glyph: 4,
            state: 0,
            x: 78.0,
            y: 4.0,
            width: 16.0,
            height: 16.0,
            circle: [0.0, 0.0, 0.0, 0.5],
            glyph_color: [0.0, 0.0, 0.0, 1.0],
        }];
        let corner = renderer
            .render_titlebar(&request, request.titlebar.as_ref().unwrap())
            .expect("render button inside rounded corner");
        assert_eq!(corner.button_mask, 1);
        assert!(corner.buttons_rendered);
        let corner_index = (12 * 100 + 86) * 4;
        assert!(corner.pixels[corner_index] < 200);

        request.radii = [0.0, 0.0, 0.0, 0.0];
        request.buttons = vec![ButtonSpec {
            glyph: 1,
            state: 0,
            x: 92.0,
            y: 4.0,
            width: 16.0,
            height: 16.0,
            circle: [1.0, 0.0, 0.0, 1.0],
            glyph_color: [1.0, 0.0, 0.0, 1.0],
        }];
        let clipped = renderer
            .render_titlebar(&request, request.titlebar.as_ref().unwrap())
            .expect("render clipped button");
        assert_eq!(clipped.button_mask, 0);
        assert!(!clipped.buttons_rendered);
        let clipped_index = (12 * 100 + 98) * 4;
        assert_eq!(
            &clipped.pixels[clipped_index..clipped_index + 4],
            &[255, 255, 255, 255]
        );
    }
}
