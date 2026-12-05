#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <windowsx.h>
#include <d3d11.h>
#include <dxgi1_5.h>
#include <d3dcompiler.h>
#include <wrl/client.h>
#include <algorithm>
#include <array>
#include <charconv>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <stdexcept>
#include <string>

using Microsoft::WRL::ComPtr;
using Clock = std::chrono::steady_clock;
using Seconds = std::chrono::duration<double>;

struct Options {
    std::string mode = "borderless";
    std::string load = "light";
    int iterations = 1;
    int duration = 0;
    bool describe = false;
    bool verifyMotion = false;
};

int integer(const std::string& value, int low, int high) {
    int parsed = 0;
    const auto result = std::from_chars(value.data(), value.data() + value.size(), parsed);
    if (result.ec != std::errc{} || result.ptr != value.data() + value.size() ||
        parsed < low || parsed > high) throw std::runtime_error("invalid integer: " + value);
    return parsed;
}

Options parse(int argc, char** argv) {
    Options opts;
    int overrideIterations = 0;
    for (int i = 1; i < argc; ++i) {
        const std::string key = argv[i];
        if (key == "--describe-config") { opts.describe = true; continue; }
        if (key == "--verify-motion") { opts.verifyMotion = true; continue; }
        if (++i == argc) throw std::runtime_error("missing value for " + key);
        const std::string value = argv[i];
        if (key == "--mode" && (value == "windowed" || value == "borderless")) opts.mode = value;
        else if (key == "--load" && (value == "light" || value == "medium" || value == "heavy")) opts.load = value;
        else if (key == "--duration") opts.duration = integer(value, 0, 86400);
        else if (key == "--iterations") overrideIterations = integer(value, 1, 256);
        else throw std::runtime_error("unknown option/value: " + key + " " + value);
    }
    opts.iterations = opts.load == "light" ? 1 : opts.load == "medium" ? 12 : 48;
    if (overrideIterations) opts.iterations = overrideIterations;
    return opts;
}

void check(HRESULT hr, const char* operation) {
    if (FAILED(hr)) {
        char message[160];
        std::snprintf(message, sizeof(message), "%s failed (HRESULT 0x%08lx)", operation, hr);
        throw std::runtime_error(message);
    }
}

volatile LONG stopping = 0;
POINT mouse = {-32000, -32000};

BOOL WINAPI onSignal(DWORD event) {
    if (event != CTRL_C_EVENT && event != CTRL_BREAK_EVENT) return FALSE;
    InterlockedExchange(&stopping, 1);
    return TRUE;
}

LRESULT CALLBACK windowProc(HWND hwnd, UINT msg, WPARAM w, LPARAM l) {
    switch (msg) {
    case WM_MOUSEMOVE: mouse = {GET_X_LPARAM(l), GET_Y_LPARAM(l)}; return 0;
    case WM_KEYDOWN: if (w == VK_ESCAPE) { PostMessageW(hwnd, WM_CLOSE, 0, 0); return 0; } break;
    case WM_DESTROY: InterlockedExchange(&stopping, 1); PostQuitMessage(0); return 0;
    }
    return DefWindowProcW(hwnd, msg, w, l);
}

HWND openWindow(const Options& opts) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    WNDCLASSW wc{};
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.lpfnWndProc = windowProc;
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.lpszClassName = L"LatencyLabD3D11";
    if (!RegisterClassW(&wc)) throw std::runtime_error("RegisterClassW failed");
    const bool full = opts.mode == "borderless";
    const DWORD style = full ? WS_POPUP : WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX;
    MONITORINFO monitor{sizeof(MONITORINFO)};
    if (!GetMonitorInfoW(MonitorFromPoint({0, 0}, MONITOR_DEFAULTTOPRIMARY), &monitor))
        throw std::runtime_error("GetMonitorInfoW failed");
    RECT bounds = monitor.rcMonitor;
    if (!full) {
        bounds = {0, 0, std::min(1280L, monitor.rcWork.right - monitor.rcWork.left - 64),
                        std::min(720L, monitor.rcWork.bottom - monitor.rcWork.top - 96)};
        AdjustWindowRect(&bounds, style, FALSE);
        OffsetRect(&bounds, monitor.rcWork.left + 32 - bounds.left, monitor.rcWork.top + 32 - bounds.top);
    }
    HWND hwnd = CreateWindowExW(0, wc.lpszClassName, L"DX11 latency probe  |  Esc to exit",
        style, bounds.left, bounds.top, bounds.right - bounds.left, bounds.bottom - bounds.top,
        nullptr, nullptr, wc.hInstance, nullptr);
    if (!hwnd) throw std::runtime_error("CreateWindowExW failed");
    ShowWindow(hwnd, SW_SHOW);
    // Some console launchers supply STARTF_USESHOWWINDOW with SW_HIDE. Windows
    // honors that startup override on the first ShowWindow call only.
    if (!IsWindowVisible(hwnd)) ShowWindow(hwnd, SW_SHOWNORMAL);
    UpdateWindow(hwnd);
    return hwnd;
}

const char* shader = R"(
cbuffer Frame : register(b0) { float4 view; float2 mouse; uint iterations; float padding; };
float4 vs(uint id : SV_VertexID) : SV_Position {
    return float4(id == 2 ? 3 : -1, id == 1 ? 3 : -1, 0, 1);
}
float4 ps(float4 p : SV_Position) : SV_Target {
    float2 uv = p.xy / view.xy;
    float t = view.z;
    float2 q = (p.xy - view.xy * .5) / view.y;
    float wave = sin(q.x * 13 + q.y * 7 + t * 1.9);
    [loop] for (uint i = 0; i < iterations; ++i) {
        q = float2(sin(q.y * 1.37 + wave), cos(q.x * 1.71 - wave)) + uv;
        wave = sin(q.x * q.y + wave * 1.24 + t * .17);
    }
    float2 pan = uv * float2(38, 24) + float2(t * 3, sin(t) * 1.6);
    float pattern = sin(pan.x * 3.2 + wave) * cos(pan.y * 2.7 - t);
    float3 color = .5 + .4 * cos(float3(.1, 2.2, 4.4) + pattern * 1.7 + wave + uv.x * 4 + t);
    float2 offset = abs(p.xy - mouse);
    if (min(offset.x, offset.y) < 2 && max(offset.x, offset.y) < 22) color = 1;
    return float4(color, 1);
})";

ComPtr<ID3DBlob> compileShader(const char* entry, const char* profile) {
    ComPtr<ID3DBlob> code, errors;
    HRESULT hr = D3DCompile(shader, std::strlen(shader), nullptr, nullptr, nullptr,
        entry, profile, D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &code, &errors);
    if (errors) std::fwrite(errors->GetBufferPointer(), 1, errors->GetBufferSize(), stderr);
    check(hr, "D3DCompile");
    return code;
}

struct Frame {
    float width, height, seconds, unused;
    float mouseX, mouseY;
    UINT iterations;
    float padding;
};
static_assert(sizeof(Frame) == 32);

std::string userObjectName(HANDLE object) {
    char name[256]{};
    DWORD size = 0;
    if (!object || !GetUserObjectInformationA(object, UOI_NAME, name, sizeof(name), &size))
        return "(unavailable)";
    return name;
}

// Only used by the explicit self-check. No readback or GPU fence in a capture.
using Tile = std::array<UINT, 32 * 32>;
Tile sampleTile(ID3D11Device* device, ID3D11DeviceContext* ctx, ID3D11Texture2D* backBuffer) {
    D3D11_TEXTURE2D_DESC desc{};
    backBuffer->GetDesc(&desc);
    D3D11_BOX box{desc.Width / 2 - 16, desc.Height / 2 - 16, 0, desc.Width / 2 + 16, desc.Height / 2 + 16, 1};
    desc.Width = desc.Height = 32;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    desc.BindFlags = desc.MiscFlags = 0;
    ComPtr<ID3D11Texture2D> staging;
    check(device->CreateTexture2D(&desc, nullptr, &staging), "CreateTexture2D(self-check)");
    ctx->CopySubresourceRegion(staging.Get(), 0, 0, 0, 0, backBuffer, 0, &box);
    D3D11_MAPPED_SUBRESOURCE mapped{};
    check(ctx->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped), "Map(self-check)");
    Tile tile{};
    for (int y = 0; y < 32; ++y) {
        std::memcpy(tile.data() + y * 32, static_cast<const BYTE*>(mapped.pData) + y * mapped.RowPitch, 32 * sizeof(UINT));
    }
    ctx->Unmap(staging.Get(), 0);
    return tile;
}

int render(const Options& opts) {
    HWND hwnd = openWindow(opts);
    SetConsoleCtrlHandler(onSignal, TRUE);
    ComPtr<IDXGIFactory2> factory;
    check(CreateDXGIFactory1(IID_PPV_ARGS(&factory)), "CreateDXGIFactory1");
    ComPtr<IDXGIAdapter1> adapter;
    check(factory->EnumAdapters1(0, &adapter), "EnumAdapters1");
    DXGI_ADAPTER_DESC1 ad{};
    check(adapter->GetDesc1(&ad), "GetAdapterDesc1");
    if (ad.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) throw std::runtime_error("software GPU selected");
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> ctx;
    D3D_FEATURE_LEVEL level = D3D_FEATURE_LEVEL_11_0;
    check(D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, 0,
        &level, 1, D3D11_SDK_VERSION, &device, nullptr, &ctx), "D3D11CreateDevice");
    ComPtr<IDXGIFactory5> factory5;
    BOOL tearing = FALSE;
    if (SUCCEEDED(factory.As(&factory5))) {
        if (FAILED(factory5->CheckFeatureSupport(DXGI_FEATURE_PRESENT_ALLOW_TEARING,
            &tearing, sizeof(tearing)))) tearing = FALSE;
    }
    DXGI_SWAP_CHAIN_DESC1 desc{};
    desc.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    desc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
    desc.SampleDesc.Count = 1;
    desc.BufferCount = 2;
    desc.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
    desc.Flags = tearing ? DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING : 0;
    ComPtr<IDXGISwapChain1> swap;
    check(factory->CreateSwapChainForHwnd(device.Get(), hwnd, &desc, nullptr, nullptr, &swap),
          "CreateSwapChainForHwnd");
    check(factory->MakeWindowAssociation(hwnd, DXGI_MWA_NO_ALT_ENTER), "MakeWindowAssociation");
    check(swap->GetDesc1(&desc), "GetDesc1");
    if (desc.SwapEffect != DXGI_SWAP_EFFECT_FLIP_DISCARD) throw std::runtime_error("unexpected swap effect");
    ComPtr<ID3D11Texture2D> buffer;
    check(swap->GetBuffer(0, IID_PPV_ARGS(&buffer)), "GetBuffer");
    ComPtr<ID3D11RenderTargetView> target;
    check(device->CreateRenderTargetView(buffer.Get(), nullptr, &target), "CreateRenderTargetView");
    ComPtr<ID3D11VertexShader> vs;
    ComPtr<ID3D11PixelShader> ps;
    auto vcode = compileShader("vs", "vs_5_0");
    auto pcode = compileShader("ps", "ps_5_0");
    check(device->CreateVertexShader(vcode->GetBufferPointer(), vcode->GetBufferSize(), nullptr, &vs), "CreateVertexShader");
    check(device->CreatePixelShader(pcode->GetBufferPointer(), pcode->GetBufferSize(), nullptr, &ps), "CreatePixelShader");
    D3D11_BUFFER_DESC constants{};
    constants.ByteWidth = sizeof(Frame);
    constants.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
    constants.Usage = D3D11_USAGE_DYNAMIC;
    constants.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
    ComPtr<ID3D11Buffer> data;
    check(device->CreateBuffer(&constants, nullptr, &data), "CreateBuffer");
    D3D11_VIEWPORT viewport{0, 0, float(desc.Width), float(desc.Height), 0, 1};
    ctx->RSSetViewports(1, &viewport);
    ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    ctx->VSSetShader(vs.Get(), nullptr, 0);
    ctx->PSSetShader(ps.Get(), nullptr, 0);
    ctx->PSSetConstantBuffers(0, 1, data.GetAddressOf());
    const UINT presentFlags = tearing ? DXGI_PRESENT_ALLOW_TEARING : 0;
    char gpu[512]{};
    WideCharToMultiByte(CP_UTF8, 0, ad.Description, -1, gpu, sizeof(gpu), nullptr, nullptr);
    HDESK input = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    std::printf("station=%s desktop=%s inputDesktop=%s visible=%d minimized=%d\n",
        userObjectName(GetProcessWindowStation()).c_str(),
        userObjectName(GetThreadDesktop(GetCurrentThreadId())).c_str(), userObjectName(input).c_str(),
        IsWindowVisible(hwnd), IsIconic(hwnd));
    if (input) CloseDesktop(input);
    std::printf("pid=%lu gpu=%s mode=%s size=%ux%u swapEffect=FLIP_DISCARD buffers=%u "
        "syncInterval=0 allowTearing=%d presentFlags=0x%x load=%s iterations=%d\n",
        GetCurrentProcessId(), gpu, opts.mode.c_str(), desc.Width, desc.Height,
        desc.BufferCount, tearing, presentFlags, opts.load.c_str(), opts.iterations);
    std::fflush(stdout);
    auto start = Clock::now(), last = start;
    unsigned long long frames = 0, previous = 0, occluded = 0;
    Tile firstTile{};
    int samples = 0;
    while (!InterlockedCompareExchange(&stopping, 0, 0)) {
        MSG msg{};
        while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if (InterlockedCompareExchange(&stopping, 0, 0)) break;
        const auto now = Clock::now();
        const double age = Seconds(now - start).count();
        if (opts.duration && age >= opts.duration) break;
        Frame frame{viewport.Width, viewport.Height, float(age), 0, float(mouse.x),
                    float(mouse.y), UINT(opts.iterations), 0};
        D3D11_MAPPED_SUBRESOURCE mapped{};
        check(ctx->Map(data.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped), "Map");
        std::memcpy(mapped.pData, &frame, sizeof(frame));
        ctx->Unmap(data.Get(), 0);
        // A successful flip-model Present unbinds the back buffer.
        ctx->OMSetRenderTargets(1, target.GetAddressOf(), nullptr);
        ctx->Draw(3, 0);
        if (opts.verifyMotion && samples < 2 && age >= 0.1 + samples * 0.5) {
            Tile tile = sampleTile(device.Get(), ctx.Get(), buffer.Get());
            if (samples == 0) firstTile = tile;
            else {
                size_t changed = 0;
                for (size_t i = 0; i < tile.size(); ++i) if (tile[i] != firstTile[i]) ++changed;
                std::printf("motionCheck changedPixels=%zu samplePixels=%zu\n", changed, tile.size());
                if (!changed) throw std::runtime_error("motion check detected identical GPU samples");
            }
            ++samples;
        }
        HRESULT hr = swap->Present(0, presentFlags);
        check(hr, "Present");
        if (hr == S_OK) ++frames;
        else if (hr == DXGI_STATUS_OCCLUDED) { ++occluded; Sleep(20); }
        if (Seconds(now - last).count() >= 1) {
            std::printf("elapsed=%.2f presentFPS=%.1f frames=%llu occluded=%llu\n",
                age, (frames - previous) / Seconds(now - last).count(), frames, occluded);
            std::fflush(stdout);
            previous = frames;
            last = now;
        }
    }
    const double elapsed = Seconds(Clock::now() - start).count();
    std::printf("done frames=%llu seconds=%.3f meanPresentFPS=%.2f occluded=%llu\n",
        frames, elapsed, frames / elapsed, occluded);
    if (IsWindow(hwnd)) DestroyWindow(hwnd);
    return frames && (!opts.verifyMotion || samples == 2) ? 0 : 2;
}

int main(int argc, char** argv) {
    try {
        if (argc == 2 && std::string(argv[1]) == "--help") {
            std::puts("dx11-probe [--mode borderless|windowed] [--load light|medium|heavy] "
                "[--iterations 1..256] [--duration 0..86400] [--describe-config] [--verify-motion]\n"
                "Duration is in seconds (0 = until Esc/close/Ctrl-C).");
            return 0;
        }
        Options opts = parse(argc, argv);
        if (opts.describe) {
            std::printf("mode=%s load=%s iterations=%d duration=%d\n",
                opts.mode.c_str(), opts.load.c_str(), opts.iterations, opts.duration);
            return 0;
        }
        return render(opts);
    } catch (const std::exception& e) {
        std::fprintf(stderr, "dx11-probe: %s\n", e.what());
        return 1;
    }
}
