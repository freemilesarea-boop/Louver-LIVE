/**
 * The web screens, driven through a fake transport.
 *
 * Which is also the point of the transport seam: the components can be tested
 * without a server, and the same components would render against the desktop's
 * backend, because neither of them knows the difference.
 */
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { TransportProvider } from "../TransportContext";
import { CloudDashboard } from "./CloudDashboard";
import { BroadcastForm } from "./BroadcastForm";
import { DeploymentBanner, ServerStatus } from "./ServerStatus";
import { Destinations } from "./Destinations";
import { SignIn } from "./SignIn";
import { AccountPanel, ContactGate, ResetPasswordPage } from "./Account";
import { Pricing } from "./Pricing";
import { CameraGallery } from "./CameraGallery";
import { BillingComplete, BillingPanel, isBillingComplete } from "./Billing";
import { LegalPage, legalPageFor } from "./Legal";
import { MediaLibrary } from "./MediaLibrary";
import { emptySchedule } from "../cloud";
import type {
  Broadcast,
  BroadcastDetail,
  CloudMedia,
  Dashboard,
  StreamDestination,
  Subscription,
} from "../cloud";
import type { Transport } from "../transport";

function broadcast(over: Partial<Broadcast> = {}): Broadcast {
  return {
    id: "b1",
    user_id: "u1",
    name: "밤 라디오",
    media_id: "m1",
    destination_id: "d1",
    loop_forever: true,
    desired_state: "stopped",
    runtime_state: "CREATED",
    restart_count: 0,
    created_at: "",
    bytes_sent: 0,
    uptime_secs: 0,
    title: "밤 라디오",
    description: "",
    tags: "",
    category: "",
    privacy: "private",
    schedule: emptySchedule(),
    item_count: 1,
    play_count: 1,
    current_index: 0,
    current_position_secs: 0,
    current_duration_secs: 0,
    cycle_duration_secs: 0,
    youtube: {},
    ...over,
  };
}

const READY_MEDIA: CloudMedia = {
  id: "m1",
  user_id: "u1",
  filename: "set.mp4",
  size_bytes: 1024 * 1024 * 700,
  state: "ready",
  duration_secs: 5340,
  width: 1920,
  height: 1080,
  fps: 30,
  video_codec: "h264",
  audio_codec: "aac",
  container: "mp4",
  bitrate_bps: 6_000_000,
  created_at: "",
};

/** The three plans, exactly as `GET /api/plans` serves them. */
const PLANS = [
  {
    id: "basic",
    label: "Basic",
    limits: {
      max_concurrent_streams: 1,
      max_storage_bytes: 15 * 1024 ** 3,
      max_upload_bytes: 10 * 1024 ** 3,
    },
    monthly_price_krw: 19900,
    description: "개인 크리에이터 / 테스트",
    active: true,
    sort_order: 1,
  },
  {
    id: "pro",
    label: "Pro",
    limits: {
      max_concurrent_streams: 2,
      max_storage_bytes: 30 * 1024 ** 3,
      max_upload_bytes: 15 * 1024 ** 3,
    },
    monthly_price_krw: 39900,
    description: "여러 채널 운영자",
    active: true,
    sort_order: 2,
  },
  {
    id: "business",
    label: "Business",
    limits: {
      max_concurrent_streams: 3,
      cctv_enabled: 1,
      max_storage_bytes: 60 * 1024 ** 3,
      max_upload_bytes: 20 * 1024 ** 3,
    },
    monthly_price_krw: 59900,
    description: "전문 채널 / 다중 라이브 운영",
    active: true,
    sort_order: 3,
  },
];

/**
 * What `GET /api/plans/enterprise` answers, as the server computes it.
 *
 * A fixture, not a rule: the tests that matter are the ones where this returns a
 * figure no formula would produce, which is how we know the page is rendering
 * the server's answer rather than its own arithmetic.
 */
function quote(channels = 4, over: Record<string, unknown> = {}) {
  return {
    channels,
    plan_id: `enterprise_${channels}`,
    label: `Enterprise ${channels}채널`,
    monthly_price_krw: channels * 19000,
    price_per_channel_krw: 19000,
    min_channels: 4,
    limits: {
      max_concurrent_streams: channels,
      max_broadcasts: channels * 10,
      max_storage_bytes: channels * 20 * 1024 ** 3,
      max_upload_bytes: 20 * 1024 ** 3,
      scheduling_enabled: 1,
      priority_recovery: 1,
      cctv_enabled: 1,
    },
    ...over,
  };
}

/** No subscription, PayApp configured — the state a new account is in. */
const NO_BILLING = {
  subscription: null,
  plan: {
    user_id: "u1",
    plan_id: "none",
    plan_label: "요금제 없음",
    status: "unsubscribed",
    limits: {},
    active: false,
    plan: null,
  },
  provider: "payapp",
  configured: true,
};

/** A PayApp record in whatever state a test needs. */
function billing(over: Record<string, unknown> = {}) {
  return {
    id: "bill-1",
    user_id: "u1",
    plan_id: "pro",
    provider: "payapp",
    provider_subscription_id: "778899",
    status: "active",
    amount_krw: 39900,
    created_at: "2026-09-27 12:00:00",
    updated_at: "2026-09-27 12:00:05",
    activated_at: "2026-09-27 12:00:05",
    cancelled_at: null,
    last_paid_at: "2026-09-27 12:00:05",
    current_period_end: "2026-10-27",
    ...over,
  };
}

/** A paid account, as `/api/billing/status` reports one. */
function paidBilling(over: Record<string, unknown> = {}) {
  return {
    subscription: billing(over),
    plan: {
      user_id: "u1",
      plan_id: "pro",
      plan_label: "Pro",
      status: "active",
      limits: { max_concurrent_streams: 2 },
      active: true,
      plan: PLANS[1],
    },
    provider: "payapp",
    configured: true,
  };
}

const DESTINATION: StreamDestination = {
  id: "d1",
  user_id: "u1",
  label: "내 채널",
  rtmps_url: "rtmps://a.rtmps.youtube.com/live2",
  key_masked: "••••••••••••",
  created_at: "",
  kind: "manual_rtmps",
};

/** A transport a test can steer, with every method present. */
function fake(over: Partial<Transport> = {}): Transport {
  const base: Transport = {
    kind: "web",
    register: vi.fn(),
    login: vi.fn(),
    logout: vi.fn(),
    me: vi.fn(),
    setContact: vi.fn(),
    changePassword: vi.fn(),
    findId: vi.fn(),
    requestPasswordReset: vi.fn(),
    confirmPasswordReset: vi.fn(),
    // Resolves, like the real one: the broadcast form reads it to decide
    // whether to offer the CCTV source, and a bare `vi.fn()` hands it
    // `undefined` where a promise belongs.
    subscription: vi.fn().mockResolvedValue({
      user_id: "u-1",
      plan_id: "pro",
      plan_label: "Pro",
      status: "active",
      limits: {},
      active: true,
      cctv_enabled: false,
    } satisfies Subscription),
    listMedia: vi.fn().mockResolvedValue([READY_MEDIA]),
    uploadMedia: vi.fn(),
    deleteMedia: vi.fn().mockResolvedValue(undefined),
    listDestinations: vi.fn().mockResolvedValue([DESTINATION]),
    createDestination: vi.fn(),
    deleteDestination: vi.fn().mockResolvedValue(undefined),
    plans: vi.fn().mockResolvedValue(PLANS),
    testCctv: vi.fn(),
    listCctvSources: vi.fn().mockResolvedValue([]),
    billingStatus: vi.fn().mockResolvedValue(NO_BILLING),
    startCheckout: vi.fn(),
    enterpriseQuote: vi.fn((channels?: number) =>
      Promise.resolve(quote(channels ?? 4)),
    ),
    startEnterpriseCheckout: vi.fn(),
    cancelBilling: vi.fn(),
    youtubeAvailability: vi
      .fn()
      .mockResolvedValue({ configured: false, redirect_uri: "" }),
    listYoutubeAccounts: vi.fn().mockResolvedValue([]),
    youtubeConsentUrl: vi.fn(),
    disconnectYoutubeAccount: vi.fn().mockResolvedValue(undefined),
    dashboard: vi.fn().mockResolvedValue({
      plan_label: "Pro",
      active: 0,
      allowed: 2,
      broadcasts: [],
    } satisfies Dashboard),
    createBroadcast: vi.fn(),
    startBroadcast: vi.fn(),
    stopBroadcast: vi.fn(),
    restartBroadcast: vi.fn(),
    deleteBroadcast: vi.fn().mockResolvedValue(undefined),
    getBroadcast: vi.fn(),
    updateBroadcast: vi.fn(),
    replaceItems: vi.fn().mockResolvedValue([]),
    logs: vi.fn().mockResolvedValue([]),
    watchDashboard: vi.fn().mockReturnValue(() => undefined),
    health: vi.fn().mockResolvedValue({
      status: "ok",
      version: "1.0.8",
      deployment: "cloud",
      checks: {
        api: true,
        database: true,
        ffmpeg: true,
        ffmpeg_rtmps: true,
        storage: true,
      },
    }),
    metrics: vi.fn().mockResolvedValue({
      deployment: "cloud",
      server: {
        cpu_percent: 12,
        memory_total_bytes: 16_000_000_000,
        memory_available_bytes: 12_000_000_000,
        process_cpu_percent: 1,
        process_memory_bytes: 50_000_000,
        disk_available_bytes: 80_000_000_000,
        egress_bytes: 1_500_000_000,
      },
      broadcasts: [],
    }),
  };
  return { ...base, ...over } as Transport;
}

function show(node: ReactElement, transport: Transport) {
  return render(
    <TransportProvider value={transport}>{node}</TransportProvider>,
  );
}

describe("the broadcast dashboard", () => {
  it("shows the plan's slots as the server reports them", async () => {
    const t = fake({
      dashboard: vi.fn().mockResolvedValue({
        plan_label: "Business",
        active: 2,
        allowed: 3,
        broadcasts: [
          broadcast({
            id: "b1",
            desired_state: "running",
            runtime_state: "RUNNING",
            uptime_secs: 3725,
            current_index: 2,
            play_count: 8,
            current_item: "Jazz Night 02.mp4",
            next_item: "Jazz Night 03.mp4",
            current_position_secs: 1934,
            current_duration_secs: 5400,
          }),
          broadcast({
            id: "b2",
            name: "낮 라디오",
            desired_state: "running",
            runtime_state: "RECONNECTING",
            restart_count: 2,
          }),
          broadcast({ id: "b3", name: "쉬는 방송" }),
        ],
      } satisfies Dashboard),
    });

    show(<CloudDashboard />, t);

    expect(await screen.findByTestId("slots")).toHaveTextContent("2 / 3");
    expect(screen.getAllByTestId("broadcast-row")).toHaveLength(3);
    // Reconnecting holds a slot, so it must not look idle.
    expect(screen.getByText("재연결 중")).toBeInTheDocument();
    expect(screen.getByText("재시작 2회")).toBeInTheDocument();
    expect(screen.getByText("1시간 02분 05초")).toBeInTheDocument();
  });

  it("warns when the slots are full, and still lets a running broadcast be stopped", async () => {
    const stop = vi
      .fn()
      .mockResolvedValue(broadcast({ desired_state: "stopped" }));
    const t = fake({
      stopBroadcast: stop,
      dashboard: vi.fn().mockResolvedValue({
        plan_label: "Basic",
        active: 1,
        allowed: 1,
        broadcasts: [
          broadcast({ desired_state: "running", runtime_state: "RUNNING" }),
        ],
      } satisfies Dashboard),
    });

    show(<CloudDashboard />, t);

    expect(await screen.findByTestId("slots")).toHaveTextContent("1 / 1");
    expect(screen.getByText(/동시 방송 수를 모두 사용/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "중지" }));
    expect(stop).toHaveBeenCalledWith("b1");
  });

  it("asks twice before deleting a broadcast", async () => {
    // 삭제 sits next to 시작 and cannot be undone: it takes the playlist, the
    // schedule and the YouTube link with it.
    const remove = vi.fn().mockResolvedValue(undefined);
    const t = fake({
      deleteBroadcast: remove,
      dashboard: vi.fn().mockResolvedValue({
        plan_label: "Basic",
        active: 0,
        allowed: 1,
        broadcasts: [broadcast({ desired_state: "stopped" })],
      } satisfies Dashboard),
    });

    show(<CloudDashboard />, t);

    await userEvent.click(await screen.findByRole("button", { name: "삭제" }));
    expect(remove).not.toHaveBeenCalled();

    // And it can be backed out of.
    await userEvent.click(screen.getByRole("button", { name: "취소" }));
    expect(remove).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "삭제" }));
    await userEvent.click(screen.getByRole("button", { name: "정말 삭제" }));
    expect(remove).toHaveBeenCalledWith("b1");
  });

  it("repeats the server's refusal instead of deciding for itself", async () => {
    // The browser is not the authority here: it asks, and shows the answer.
    const t = fake({
      startBroadcast: vi
        .fn()
        .mockRejectedValue(
          new Error("max_concurrent_streams 한도를 초과했습니다 (1/1)"),
        ),
      dashboard: vi.fn().mockResolvedValue({
        plan_label: "Basic",
        active: 0,
        allowed: 1,
        broadcasts: [broadcast()],
      } satisfies Dashboard),
    });

    show(<CloudDashboard />, t);
    await userEvent.click(await screen.findByRole("button", { name: "시작" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "max_concurrent_streams 한도를 초과했습니다 (1/1)",
    );
  });

  it("subscribes once for live updates and unsubscribes on the way out", async () => {
    const stop = vi.fn();
    const watch = vi.fn().mockReturnValue(stop);
    const t = fake({ watchDashboard: watch });

    const view = show(<CloudDashboard />, t);
    await waitFor(() => expect(watch).toHaveBeenCalledTimes(1));
    view.unmount();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe("stream destinations", () => {
  it("sends a key once and leaves no copy anywhere in the page", async () => {
    const KEY = "abcd-1234-efgh-5678";
    const created = vi.fn().mockResolvedValue(DESTINATION);
    const t = fake({
      createDestination: created,
      listDestinations: vi.fn().mockResolvedValue([]),
    });

    show(<Destinations />, t);
    await userEvent.click(
      await screen.findByRole("button", { name: "대상 추가" }),
    );
    await userEvent.type(screen.getByLabelText("스트림 키"), KEY);
    await userEvent.click(screen.getByRole("button", { name: "저장" }));

    await waitFor(() => expect(created).toHaveBeenCalled());
    expect(created.mock.calls[0]?.[0]).toMatchObject({ stream_key: KEY });
    // §9, checked rather than asserted in a comment: not in storage, and not
    // left in the DOM either.
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(document.body.innerHTML).not.toContain(KEY);
  });

  it("shows dots, never a key, for a saved destination", async () => {
    show(<Destinations />, fake());
    expect(await screen.findByTestId("masked-key")).toHaveTextContent(
      "••••••••••••",
    );
    expect(document.body.innerHTML).not.toContain("abcd");
  });
});

describe("the media library", () => {
  it("shows what is happening to a video without asking the user to decide", async () => {
    const t = fake({
      listMedia: vi
        .fn()
        .mockResolvedValue([
          { ...READY_MEDIA, id: "m2", filename: "new.mp4", state: "preparing" },
          READY_MEDIA,
        ]),
    });

    show(<MediaLibrary />, t);

    expect(await screen.findByText("변환 중")).toBeInTheDocument();
    expect(screen.getByText("사용 가능")).toBeInTheDocument();
    // No "최적화" anywhere, and no button asking for a decision about it.
    expect(document.body.textContent).not.toContain("최적화");
    // A video still being prepared cannot be deleted out from under the worker.
    const rows = screen.getAllByTestId("media-row");
    expect(rows[0]?.querySelector("button")).toBeDisabled();
  });

  it("says what a video costs, and what it is made of", async () => {
    const t = fake({
      listMedia: vi.fn().mockResolvedValue([
        // Needed no conversion: one file, and the line says so rather than
        // leaving a person to wonder where the other 10GB went.
        {
          ...READY_MEDIA,
          id: "d1",
          filename: "direct.mp4",
          size_bytes: 716_195_569,
          source_bytes: 716_195_569,
          prepared_bytes: 0,
        },
        // Needed one: the total is still the total, with its two halves.
        {
          ...READY_MEDIA,
          id: "c1",
          filename: "converted.mp4",
          size_bytes: 11_853_776_847,
          source_bytes: 716_195_569,
          prepared_bytes: 11_137_581_278,
        },
        // Prepared before the split was recorded: the total alone, because
        // the halves are not known and guessing them would be worse.
        {
          ...READY_MEDIA,
          id: "l1",
          filename: "legacy.mp4",
          size_bytes: 11_853_776_847,
          source_bytes: null,
          prepared_bytes: null,
        },
      ]),
    });

    show(<MediaLibrary />, t);

    expect(
      await screen.findByText(/683\.0 MB · 변환 없이 그대로 송출/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/11\.0 GB \(원본 683\.0 MB \+ 변환본 10\.4 GB\)/),
    ).toBeInTheDocument();
    const rows = screen.getAllByTestId("media-row");
    expect(rows[2]?.textContent).toContain("11.0 GB");
    expect(rows[2]?.textContent).not.toContain("원본");
  });

  it("reports an upload that the plan refuses", async () => {
    const t = fake({
      uploadMedia: vi.fn().mockRejectedValue(
        // Exactly what the server sends for this refusal, so the test breaks
        // if the wording there changes.
        new Error("파일이 너무 큽니다 (4.0GB / 한 파일 최대 2.0GB)."),
      ),
    });

    show(<MediaLibrary />, t);
    await userEvent.upload(
      screen.getByLabelText("영상 파일"),
      new File(["x"], "big.mp4", { type: "video/mp4" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "파일이 너무 큽니다",
    );
  });
});

describe("where this is running", () => {
  it("says CLOUD when the server says cloud, and says what that means", async () => {
    show(<DeploymentBanner />, fake());

    const banner = await screen.findByTestId("deployment-banner");
    expect(banner).toHaveAttribute("data-deployment", "cloud");
    expect(banner).toHaveTextContent("REMOTE CLOUD SERVER");
    expect(banner).toHaveTextContent(
      "브라우저나 이 컴퓨터를 꺼도 방송은 계속됩니다",
    );
  });

  it("warns on a laptop, because closing it ends the broadcast", async () => {
    const t = fake({
      health: vi.fn().mockResolvedValue({
        status: "ok",
        version: "1.0.8",
        deployment: "local",
        checks: {
          api: true,
          database: true,
          ffmpeg: true,
          ffmpeg_rtmps: true,
          storage: true,
        },
      }),
    });
    show(<DeploymentBanner />, t);

    const banner = await screen.findByTestId("deployment-banner");
    expect(banner).toHaveAttribute("data-deployment", "local");
    expect(banner).toHaveTextContent("LOCAL DEVELOPMENT");
    expect(banner).toHaveTextContent(
      "컴퓨터를 끄거나 절전되면 방송도 끝납니다",
    );
  });

  it("names the part that is failing rather than just going red", async () => {
    const t = fake({
      health: vi.fn().mockResolvedValue({
        status: "degraded",
        version: "1.0.8",
        deployment: "cloud",
        checks: {
          api: true,
          database: true,
          ffmpeg: false,
          ffmpeg_rtmps: false,
          storage: true,
        },
      }),
    });
    show(<DeploymentBanner />, t);

    expect(await screen.findByTestId("health-degraded")).toHaveTextContent(
      "ffmpeg",
    );
  });
});

describe("the metrics a long test needs", () => {
  it("shows per-broadcast uptime, bytes, bitrate, restarts and the pid", async () => {
    const t = fake({
      metrics: vi.fn().mockResolvedValue({
        deployment: "cloud",
        server: {
          cpu_percent: 7,
          memory_total_bytes: 16_000_000_000,
          memory_available_bytes: 12_000_000_000,
          process_cpu_percent: 1,
          process_memory_bytes: 50_000_000,
          disk_available_bytes: 80_000_000_000,
          egress_bytes: 1_500_000_000,
        },
        broadcasts: [
          {
            id: "b1",
            name: "밤 라디오",
            runtime_state: "RUNNING",
            uptime_secs: 3725,
            bytes_sent: 2_793_000_000,
            average_bitrate_bps: 5_998_000,
            restart_count: 2,
            last_error: null,
            ffmpeg_pid: 4242,
            last_heartbeat: null,
          },
        ],
      }),
    });

    show(<ServerStatus />, t);

    const row = await screen.findByTestId("metrics-row");
    expect(row).toHaveTextContent("밤 라디오");
    expect(row).toHaveTextContent("송출 중");
    expect(row).toHaveTextContent("1시간 02분 05초");
    expect(row).toHaveTextContent("6.00 Mbps");
    expect(row).toHaveTextContent("4242");
    // Every check the operator asked for, named rather than rolled into one dot.
    const checks = await screen.findByTestId("health-checks");
    for (const name of ["api", "database", "ffmpeg", "storage"]) {
      expect(checks).toHaveTextContent(name);
    }
  });
});

describe("the operations card", () => {
  it("shows what is playing, what is next, and where in the playlist", async () => {
    const t = fake({
      dashboard: vi.fn().mockResolvedValue({
        plan_label: "Business",
        active: 1,
        allowed: 3,
        broadcasts: [
          broadcast({
            desired_state: "running",
            runtime_state: "RUNNING",
            uptime_secs: 7200,
            bytes_sent: 5_400_000_000,
            item_count: 8,
            play_count: 8,
            current_index: 2,
            current_item: "Jazz Night 02.mp4",
            next_item: "Jazz Night 03.mp4",
            current_position_secs: 1934,
            current_duration_secs: 5400,
          }),
        ],
      } satisfies Dashboard),
    });

    show(<CloudDashboard />, t);

    expect(await screen.findByTestId("now-playing")).toHaveTextContent(
      "Jazz Night 02.mp4",
    );
    expect(screen.getByTestId("next-up")).toHaveTextContent(
      "Jazz Night 03.mp4",
    );
    expect(screen.getByTestId("playlist-progress")).toHaveTextContent("2 / 8");
    // 32:14 of 1:30:00, as the brief's example asks for.
    expect(screen.getByText("32분 14초 / 1시간 30분 00초")).toBeInTheDocument();
    // 5.4 GB over two hours is 6 Mbps.
    expect(screen.getByText("6.00 Mbps")).toBeInTheDocument();
    // "송출 중" means FFmpeg is publishing to an ingest — not that YouTube has
    // made it public. The card says which, and where it is sending.
    expect(screen.getByText("RTMPS 전송 중")).toBeInTheDocument();
    expect(screen.getByText(/a\.rtmps\.youtube\.com/)).toBeInTheDocument();
    expect(screen.getByText(/실시간 시작/)).toBeInTheDocument();
    // A live broadcast offers a stop, never a delete.
    expect(screen.getByRole("button", { name: "중지" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "삭제" }),
    ).not.toBeInTheDocument();
  });

  it("says a stopped broadcast is scheduled, and when", async () => {
    const tomorrow = new Date(Date.now() + 86_400_000);
    tomorrow.setHours(21, 0, 0, 0);
    const t = fake({
      dashboard: vi.fn().mockResolvedValue({
        plan_label: "Pro",
        active: 0,
        allowed: 2,
        broadcasts: [
          broadcast({
            schedule: {
              ...emptySchedule(),
              enabled: true,
              start_at: tomorrow.toISOString(),
              repeat_days: 0b111_1111,
            },
          }),
        ],
      } satisfies Dashboard),
    });

    show(<CloudDashboard />, t);
    expect(await screen.findByText("예약됨")).toBeInTheDocument();
    expect(screen.getByTestId("schedule-label")).toHaveTextContent("매일");
  });
});

describe("making a broadcast", () => {
  const VIDEOS: CloudMedia[] = [
    { ...READY_MEDIA, id: "m1", filename: "one.mp4", duration_secs: 60 },
    { ...READY_MEDIA, id: "m2", filename: "two.mp4", duration_secs: 120 },
    { ...READY_MEDIA, id: "m3", filename: "three.mp4", duration_secs: 30 },
  ];

  function withVideos(over: Partial<Transport> = {}) {
    return fake({ listMedia: vi.fn().mockResolvedValue(VIDEOS), ...over });
  }

  /**
   * The same, on Business.
   *
   * The CCTV source is sold with that plan, so a test about the field has to
   * say which plan it is on — the default account in `fake` is not on it, and
   * that is the point of the test below this block.
   */
  function withCamera(over: Partial<Transport> = {}) {
    return withVideos({
      subscription: vi.fn().mockResolvedValue({
        user_id: "u-1",
        plan_id: "business",
        plan_label: "Business",
        status: "active",
        limits: {},
        active: true,
        cctv_enabled: true,
      } satisfies Subscription),
      ...over,
    });
  }

  it("builds a playlist of several videos and sends it in order", async () => {
    const created = vi.fn().mockResolvedValue({});
    const t = withVideos({ createBroadcast: created });
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      t,
    );

    for (const name of ["+ one.mp4", "+ two.mp4", "+ three.mp4"]) {
      await userEvent.click(await screen.findByRole("button", { name }));
    }
    expect(screen.getAllByTestId("playlist-row")).toHaveLength(3);

    await userEvent.type(screen.getByLabelText("이름"), "밤 라디오");
    await userEvent.click(
      screen.getByRole("button", { name: /^방송 만들기$/ }),
    );

    await waitFor(() => expect(created).toHaveBeenCalled());
    const sent = created.mock.calls[0]?.[0];
    expect(sent.items.map((i: { media_id: string }) => i.media_id)).toEqual([
      "m1",
      "m2",
      "m3",
    ]);
    expect(sent.name).toBe("밤 라디오");
    expect(sent.loop_forever).toBe(true);
    expect(sent.destination_id).toBe("d1");
  });

  // --- the traffic-CCTV test source (PoC) -------------------------------

  it("asks for nothing extra until a live video source is chosen", async () => {
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      withVideos(),
    );
    // The form opens on the behaviour every broadcast has always had.
    expect(await screen.findByLabelText("영상 소스")).toHaveValue("playlist");
    expect(screen.queryByLabelText("CCTV 주소")).not.toBeInTheDocument();
  });

  /** A probe result for a camera that works. */
  const WORKING_CAM = {
    ok: true,
    message: "연결됨 · h264 · 1280×720",
    video_codec: "h264",
    width: 1280,
    height: 720,
    fps: "30",
    stream_type: "hls",
    has_audio: false,
  };

  it("does not offer the CCTV source to an account whose plan lacks it", async () => {
    // `withVideos` leaves the account on the default fake subscription, which
    // is Pro. The server would answer 402; the form does not get that far.
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      withVideos(),
    );

    const source = await screen.findByLabelText("영상 소스");
    const cctv = within(source).getByRole("option", { name: /CCTV/ });
    expect(cctv).toBeDisabled();
    expect(cctv).toHaveTextContent("Business 요금제 전용");
    expect(screen.getByTestId("cctv-upsell")).toHaveTextContent(
      "무료 체험으로 받은 권한에는 포함되지 않습니다",
    );
  });

  it("offers it once the account is on the plan that carries it", async () => {
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      withCamera(),
    );

    const source = await screen.findByLabelText("영상 소스");
    await waitFor(() =>
      expect(
        within(source).getByRole("option", { name: /CCTV/ }),
      ).toBeEnabled(),
    );
    expect(screen.queryByTestId("cctv-upsell")).not.toBeInTheDocument();
  });

  it("fills the address from the catalogue instead of making anyone find a link", async () => {
    const CAMERAS = [
      {
        id: "c1",
        region: "KR",
        provider: "한국도로공사",
        name: "경부선 서울요금소",
        url: "https://93.184.216.34/kr/a.m3u8",
        active: true,
        checked_ok: true,
      },
      {
        id: "c2",
        region: "GB",
        provider: "TfL",
        name: "A40 Westway",
        url: "https://93.184.216.34/gb/b.m3u8",
        active: true,
        checked_ok: true,
      },
    ];
    const t = withCamera({
      listCctvSources: vi.fn().mockResolvedValue(CAMERAS),
    });
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      t,
    );

    await userEvent.selectOptions(
      await screen.findByLabelText("영상 소스"),
      "traffic_cctv",
    );

    // The catalogue is only asked for once the panel is open.
    const cameras = await screen.findByLabelText("CCTV 카메라");
    expect(t.listCctvSources).toHaveBeenCalled();

    // Grouped by region, and the first region is chosen for the reader.
    expect(screen.getByLabelText("CCTV 지역")).toHaveValue("GB");
    expect(
      within(cameras).getByRole("option", { name: /A40 Westway/ }),
    ).toBeInTheDocument();
    expect(
      within(cameras).queryByRole("option", { name: /경부선/ }),
    ).not.toBeInTheDocument();

    await userEvent.selectOptions(screen.getByLabelText("CCTV 지역"), "KR");
    await userEvent.selectOptions(
      screen.getByLabelText("CCTV 카메라"),
      "https://93.184.216.34/kr/a.m3u8",
    );
    expect(screen.getByLabelText("CCTV 주소")).toHaveValue(
      "https://93.184.216.34/kr/a.m3u8",
    );

    // Picking is not proving: a catalogue row was opened by the server once,
    // which is not the same as it being open now. The connection test is still
    // what lets it save.
    const save = screen.getByRole("button", { name: /^방송 만들기$/ });
    expect(save).toBeDisabled();
    expect(
      screen.getByText("저장하기 전에 연결 테스트를 실행해 주세요."),
    ).toBeInTheDocument();
    await userEvent.click(save);
    expect(t.createBroadcast).not.toHaveBeenCalled();
  });

  // Two thousand cameras under one region is not a hypothetical: `region` is a
  // country code, so every US feed shares `US`. These two cover the only ways
  // out of a list that long — narrow by authority, or search by road.
  const US_CAMERAS = [
    {
      id: "d1",
      region: "US",
      provider: "DelDOT (Delaware)",
      name: "I-95 at Christiana",
      url: "https://93.184.216.34/de/1.m3u8",
      active: true,
      checked_ok: true,
    },
    {
      id: "v1",
      region: "US",
      provider: "VDOT (Virginia)",
      name: "I-64 AT PARHAM (Henrico County)",
      url: "https://93.184.216.34/va/1.m3u8",
      active: true,
      checked_ok: true,
    },
    {
      id: "v2",
      region: "US",
      provider: "VDOT (Virginia)",
      name: "RT 50 AT PATRICK HENRY DR. (Arlington County)",
      url: "https://93.184.216.34/va/2.m3u8",
      active: true,
      checked_ok: true,
    },
  ];

  it("separates two states that share one region code, by authority", async () => {
    const t = withCamera({
      listCctvSources: vi.fn().mockResolvedValue(US_CAMERAS),
    });
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      t,
    );
    await userEvent.selectOptions(
      await screen.findByLabelText("영상 소스"),
      "traffic_cctv",
    );

    // One region, two authorities, so the authority gets a select of its own.
    const providers = await screen.findByLabelText("CCTV 제공처");
    expect(screen.getByLabelText("CCTV 지역")).toHaveValue("US");
    expect(providers).toHaveValue("DelDOT (Delaware)");

    const cameras = screen.getByLabelText("CCTV 카메라");
    expect(
      within(cameras).getByRole("option", { name: /Christiana/ }),
    ).toBeInTheDocument();
    expect(
      within(cameras).queryByRole("option", { name: /PARHAM/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("cctv-count")).toHaveTextContent("1대");

    await userEvent.selectOptions(providers, "VDOT (Virginia)");
    expect(
      within(cameras).getByRole("option", { name: /PARHAM/ }),
    ).toBeInTheDocument();
    expect(
      within(cameras).queryByRole("option", { name: /Christiana/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("cctv-count")).toHaveTextContent("2대");
  });

  it("keeps the chosen camera in the list when the search would hide it", async () => {
    const t = withCamera({
      listCctvSources: vi.fn().mockResolvedValue(US_CAMERAS),
    });
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      t,
    );
    await userEvent.selectOptions(
      await screen.findByLabelText("영상 소스"),
      "traffic_cctv",
    );
    await userEvent.selectOptions(
      await screen.findByLabelText("CCTV 제공처"),
      "VDOT (Virginia)",
    );

    const search = screen.getByLabelText("CCTV 카메라 검색");
    await userEvent.type(search, "parham");
    const cameras = screen.getByLabelText("CCTV 카메라");
    // Case does not matter: nobody types a road name in the data's own case.
    expect(
      within(cameras).getByRole("option", { name: /PARHAM/ }),
    ).toBeInTheDocument();
    expect(
      within(cameras).queryByRole("option", { name: /PATRICK HENRY/ }),
    ).not.toBeInTheDocument();

    await userEvent.selectOptions(cameras, "https://93.184.216.34/va/1.m3u8");
    expect(screen.getByLabelText("CCTV 주소")).toHaveValue(
      "https://93.184.216.34/va/1.m3u8",
    );

    // A search that matches nothing must not silently drop the choice that is
    // already made — the address field would still hold it while the select
    // claimed "직접 입력".
    await userEvent.clear(search);
    await userEvent.type(search, "zzzz");
    expect(screen.getByTestId("cctv-count")).toHaveTextContent(
      "검색어에 맞는 카메라가 없습니다.",
    );
    expect(screen.getByLabelText("CCTV 카메라")).toHaveValue(
      "https://93.184.216.34/va/1.m3u8",
    );
  });

  it("does not ask which authority when a region has only one", async () => {
    const t = withCamera({
      listCctvSources: vi
        .fn()
        .mockResolvedValue(US_CAMERAS.filter((c) => c.id === "d1")),
    });
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      t,
    );
    await userEvent.selectOptions(
      await screen.findByLabelText("영상 소스"),
      "traffic_cctv",
    );
    await screen.findByLabelText("CCTV 카메라");
    expect(screen.queryByLabelText("CCTV 제공처")).not.toBeInTheDocument();
  });

  it("says so when there is no catalogue to pick from", async () => {
    const t = withCamera({ listCctvSources: vi.fn().mockResolvedValue([]) });
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      t,
    );
    await userEvent.selectOptions(
      await screen.findByLabelText("영상 소스"),
      "traffic_cctv",
    );
    expect(await screen.findByTestId("cctv-no-catalogue")).toHaveTextContent(
      "주소를 직접 입력",
    );
    expect(screen.queryByLabelText("CCTV 카메라")).not.toBeInTheDocument();
  });

  it("sends the CCTV address with the broadcast, and the playlist with it", async () => {
    const created = vi.fn().mockResolvedValue({});
    const t = withCamera({
      createBroadcast: created,
      testCctv: vi.fn().mockResolvedValue(WORKING_CAM),
    });
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      t,
    );

    // The playlist is still what supplies the sound, so it is still required.
    await userEvent.click(
      await screen.findByRole("button", { name: "+ one.mp4" }),
    );
    await userEvent.selectOptions(
      screen.getByLabelText("영상 소스"),
      "traffic_cctv",
    );
    await userEvent.type(
      screen.getByLabelText("CCTV 주소"),
      "https://cam.example/live/a.m3u8",
    );
    // The address has to be opened by the server before it can be saved; an
    // unreadable one does not fail at save time, it fails on air.
    await userEvent.click(screen.getByRole("button", { name: "연결 테스트" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /^방송 만들기$/ }),
      ).toBeEnabled(),
    );
    await userEvent.click(
      screen.getByRole("button", { name: /^방송 만들기$/ }),
    );

    await waitFor(() => expect(created).toHaveBeenCalled());
    const sent = created.mock.calls[0]?.[0];
    expect(sent.cctv_url).toBe("https://cam.example/live/a.m3u8");
    expect(sent.items.map((i: { media_id: string }) => i.media_id)).toEqual([
      "m1",
    ]);
  });

  it("will not save a CCTV address the server has not opened", async () => {
    // The gap this closes: an unreadable address used to save cleanly, and the
    // broadcast then failed every sixty seconds for ever.
    const created = vi.fn().mockResolvedValue({});
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      withCamera({ createBroadcast: created }),
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "+ one.mp4" }),
    );
    await userEvent.selectOptions(
      screen.getByLabelText("영상 소스"),
      "traffic_cctv",
    );
    await userEvent.type(
      screen.getByLabelText("CCTV 주소"),
      "https://www.youtube.com/watch?v=x",
    );

    const save = screen.getByRole("button", { name: /^방송 만들기$/ });
    expect(save).toBeDisabled();
    expect(
      screen.getByText("저장하기 전에 연결 테스트를 실행해 주세요."),
    ).toBeInTheDocument();
    await userEvent.click(save);
    expect(created).not.toHaveBeenCalled();
  });

  it("will not save on a failed test either", async () => {
    const created = vi.fn().mockResolvedValue({});
    const testCctv = vi.fn().mockResolvedValue({
      ok: false,
      reason: "unsupported",
      message: "읽을 수 있는 스트림 형식이 아닙니다.",
      has_audio: false,
    });
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      withCamera({ createBroadcast: created, testCctv }),
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "+ one.mp4" }),
    );
    await userEvent.selectOptions(
      screen.getByLabelText("영상 소스"),
      "traffic_cctv",
    );
    await userEvent.type(
      screen.getByLabelText("CCTV 주소"),
      "https://cam.example/x",
    );
    await userEvent.click(screen.getByRole("button", { name: "연결 테스트" }));

    await waitFor(() =>
      expect(
        screen.getByText(
          "이 주소로는 송출할 수 없습니다. 위의 실패 이유를 확인해 주세요.",
        ),
      ).toBeInTheDocument(),
    );
    expect(
      screen.getByRole("button", { name: /^방송 만들기$/ }),
    ).toBeDisabled();
    expect(created).not.toHaveBeenCalled();
  });

  it("stops trusting a successful test once the address is edited", async () => {
    // Otherwise a working camera's result would be the evidence for whatever
    // address was pasted over it.
    const created = vi.fn().mockResolvedValue({});
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      withCamera({
        createBroadcast: created,
        testCctv: vi.fn().mockResolvedValue(WORKING_CAM),
      }),
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "+ one.mp4" }),
    );
    await userEvent.selectOptions(
      screen.getByLabelText("영상 소스"),
      "traffic_cctv",
    );
    const field = screen.getByLabelText("CCTV 주소");
    await userEvent.type(field, "https://cam.example/good.m3u8");
    await userEvent.click(screen.getByRole("button", { name: "연결 테스트" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /^방송 만들기$/ }),
      ).toBeEnabled(),
    );

    // One more character, and the result no longer describes this address.
    await userEvent.type(field, "x");
    expect(
      screen.getByRole("button", { name: /^방송 만들기$/ }),
    ).toBeDisabled();
    expect(
      screen.getByText(
        "주소가 바뀌었습니다. 연결 테스트를 다시 실행해 주세요.",
      ),
    ).toBeInTheDocument();
  });

  it("says plainly that a watch-page link is not a stream", async () => {
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      withCamera(),
    );
    await userEvent.selectOptions(
      await screen.findByLabelText("영상 소스"),
      "traffic_cctv",
    );
    // The field already explains what an acceptable address looks like; what
    // was missing is that a watch-page link is not one of them.
    expect(
      screen.getByText(/시청 페이지 링크는 사용할 수/),
    ).toBeInTheDocument();
    expect(screen.getByText(/YouTube·Twitch·치지직/)).toBeInTheDocument();
  });

  it("asks nothing of a playlist broadcast", async () => {
    // The gate is for the CCTV source only; an ordinary broadcast must not
    // suddenly need a connection test.
    const created = vi.fn().mockResolvedValue({});
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      withVideos({ createBroadcast: created }),
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "+ one.mp4" }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: /^방송 만들기$/ }),
    );
    await waitFor(() => expect(created).toHaveBeenCalled());
    expect(created.mock.calls[0]?.[0].cctv_url).toBe("");
  });

  it("shows what the server found, and leaves the judging to it", async () => {
    const testCctv = vi.fn().mockResolvedValue({
      ok: true,
      message: "연결됨 · h264 · 1280×720",
      video_codec: "h264",
      width: 1280,
      height: 720,
      fps: "30",
      stream_type: "hls",
      has_audio: true,
    });
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      withCamera({ testCctv }),
    );
    await userEvent.selectOptions(
      await screen.findByLabelText("영상 소스"),
      "traffic_cctv",
    );
    await userEvent.type(
      screen.getByLabelText("CCTV 주소"),
      "https://cam.example/live/a.m3u8",
    );
    await userEvent.click(screen.getByRole("button", { name: "연결 테스트" }));

    expect(testCctv).toHaveBeenCalledWith("https://cam.example/live/a.m3u8");
    expect(await screen.findByRole("status")).toHaveTextContent("SUCCESS");
    expect(screen.getByText("resolution: 1280×720")).toBeInTheDocument();
  });

  it("says what went wrong when the server refuses the address", async () => {
    const testCctv = vi
      .fn()
      .mockRejectedValue(new Error("127.0.0.1 는 루프백 주소로 연결됩니다."));
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      withCamera({ testCctv }),
    );
    await userEvent.selectOptions(
      await screen.findByLabelText("영상 소스"),
      "traffic_cctv",
    );
    await userEvent.type(
      screen.getByLabelText("CCTV 주소"),
      "http://127.0.0.1/a.m3u8",
    );
    await userEvent.click(screen.getByRole("button", { name: "연결 테스트" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("루프백");
  });

  it("reorders, repeats and disables, and sends exactly that", async () => {
    const created = vi.fn().mockResolvedValue({});
    const t = withVideos({ createBroadcast: created });
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      t,
    );

    await userEvent.click(
      await screen.findByRole("button", { name: "+ one.mp4" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "+ two.mp4" }));
    await userEvent.click(screen.getByRole("button", { name: "+ three.mp4" }));

    // Move the third to the top, repeat it twice, and switch the second off.
    await userEvent.click(
      screen.getByRole("button", { name: "three.mp4 위로" }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: "three.mp4 위로" }),
    );
    await userEvent.clear(screen.getByLabelText("three.mp4 반복 횟수"));
    await userEvent.type(screen.getByLabelText("three.mp4 반복 횟수"), "2");
    await userEvent.click(screen.getByLabelText("two.mp4 사용"));

    await userEvent.click(
      screen.getByRole("button", { name: /^방송 만들기$/ }),
    );
    await waitFor(() => expect(created).toHaveBeenCalled());

    expect(created.mock.calls[0]?.[0].items).toEqual([
      { media_id: "m3", enabled: true, repeat_count: 2 },
      { media_id: "m1", enabled: true, repeat_count: 1 },
      { media_id: "m2", enabled: false, repeat_count: 1 },
    ]);
  });

  it("cannot be saved with an empty playlist", async () => {
    const t = withVideos();
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      t,
    );
    expect(
      await screen.findByRole("button", { name: /^방송 만들기$/ }),
    ).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "+ one.mp4" }));
    expect(screen.getByRole("button", { name: /^방송 만들기$/ })).toBeEnabled();
  });

  it("keeps 247streams metadata separate from what YouTube shows", async () => {
    const t = withVideos();
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      t,
    );
    // The warning is the point: a pasted stream key cannot set a YouTube title,
    // and the form says so where the title is typed.
    expect(
      await screen.findByText(/YouTube의 제목·설명·공개/),
    ).toBeInTheDocument();
  });

  it("offers no sending settings, because nothing reads one", async () => {
    const created = vi.fn().mockResolvedValue({});
    const t = withVideos({ createBroadcast: created });
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      t,
    );

    // The card says what the sender actually does, which is the whole of what
    // there is to say about it.
    expect(await screen.findByText(/서버가 정합니다/)).toBeInTheDocument();
    expect(screen.getByText(/다시 인코딩하지 않고 그대로/)).toBeInTheDocument();

    // These four were stored and validated and never read by anything, and a
    // form that collects them is a promise the encoder does not keep. There is
    // no "고급 설정" to open any more, and nothing behind it.
    expect(
      screen.queryByRole("button", { name: "고급 설정" }),
    ).not.toBeInTheDocument();
    for (const label of [
      "해상도",
      "프레임레이트",
      "영상 비트레이트",
      "음성 비트레이트",
    ]) {
      expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
    }

    await userEvent.click(screen.getByRole("button", { name: "+ one.mp4" }));
    await userEvent.click(
      screen.getByRole("button", { name: /^방송 만들기$/ }),
    );
    await waitFor(() => expect(created).toHaveBeenCalled());
    // Not "settings: auto" — no such field. An API that still accepted one
    // would be a place for it to come back.
    expect(created.mock.calls[0]?.[0]).not.toHaveProperty("settings");
  });

  it("schedules in the reader own clock and sends UTC", async () => {
    const created = vi.fn().mockResolvedValue({});
    const t = withVideos({ createBroadcast: created });
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      t,
    );

    await userEvent.click(
      await screen.findByRole("button", { name: "+ one.mp4" }),
    );
    await userEvent.click(screen.getByRole("switch", { name: "예약 시작" }));
    const box = screen.getByLabelText("시작 시각");
    await userEvent.type(box, "2026-11-01T21:00");
    await userEvent.click(screen.getByRole("button", { name: "매일" }));
    await userEvent.click(
      screen.getByRole("button", { name: /^방송 만들기$/ }),
    );

    await waitFor(() => expect(created).toHaveBeenCalled());
    const sched = created.mock.calls[0]?.[0].schedule;
    expect(sched.enabled).toBe(true);
    expect(sched.repeat_days).toBe(0b111_1111);
    // Stored as an instant, not as the text that was typed.
    expect(new Date(sched.start_at).toISOString()).toBe(sched.start_at);
    expect(new Date(sched.start_at).getHours()).toBe(21);
  });

  it("saves an edit as a patch and a playlist replacement", async () => {
    const detail: BroadcastDetail = {
      ...broadcast({ id: "b9", name: "기존", item_count: 1 }),
      items: [
        {
          id: "i1",
          broadcast_id: "b9",
          media_id: "m1",
          position: 0,
          enabled: true,
          repeat_count: 1,
          filename: "one.mp4",
          duration_secs: 60,
          state: "ready",
        },
      ],
    };
    const update = vi.fn().mockResolvedValue(detail);
    const replace = vi.fn().mockResolvedValue([]);
    const t = withVideos({ updateBroadcast: update, replaceItems: replace });

    show(
      <BroadcastForm
        editing={detail}
        onDone={() => undefined}
        onCancel={() => undefined}
      />,
      t,
    );

    // The existing playlist is there to edit, not a blank one.
    expect(await screen.findByText("one.mp4")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "+ two.mp4" }));
    await userEvent.click(screen.getByRole("button", { name: "저장" }));

    await waitFor(() => expect(replace).toHaveBeenCalled());
    expect(update.mock.calls[0]?.[0]).toBe("b9");
    expect(replace.mock.calls[0]?.[1]).toEqual([
      { media_id: "m1", enabled: true, repeat_count: 1 },
      { media_id: "m2", enabled: true, repeat_count: 1 },
    ]);
  });
});

describe("connecting a YouTube account", () => {
  const ACCOUNT = {
    id: "y1",
    user_id: "u1",
    provider: "youtube",
    channel_id: "UC-1",
    channel_title: "COLORISTE",
    thumbnail_url: null,
    token_expiry: null,
    created_at: "",
    updated_at: "",
    last_verified_at: null,
  };

  it("says an unconfigured server is unconfigured instead of offering a button that fails", async () => {
    const t = fake({
      youtubeAvailability: vi
        .fn()
        .mockResolvedValue({ configured: false, redirect_uri: "" }),
    });
    show(<Destinations />, t);

    expect(
      await screen.findByText(/YouTube 연결이 준비되지 않았습니다/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "YouTube 계정 연결" }),
    ).not.toBeInTheDocument();
    // And the pasted-key path is still offered, because it still works.
    expect(
      screen.getByRole("button", { name: "대상 추가" }),
    ).toBeInTheDocument();
  });

  it("shows a connected channel, and the redirect URI an operator has to register", async () => {
    const t = fake({
      youtubeAvailability: vi.fn().mockResolvedValue({
        configured: true,
        redirect_uri: "https://live.example.com/api/youtube/oauth/callback",
      }),
      listYoutubeAccounts: vi.fn().mockResolvedValue([ACCOUNT]),
    });
    show(<Destinations />, t);

    expect(await screen.findByText("COLORISTE")).toBeInTheDocument();
    expect(screen.getByText("UC-1")).toBeInTheDocument();
    expect(screen.getByText("연결됨")).toBeInTheDocument();
    expect(
      screen.getByText("https://live.example.com/api/youtube/oauth/callback"),
    ).toBeInTheDocument();
  });

  it("asks the server for the consent URL rather than building one itself", async () => {
    const consent = vi
      .fn()
      .mockResolvedValue(
        "https://accounts.google.com/o/oauth2/v2/auth?state=s",
      );
    const assign = vi.fn();
    // jsdom's location cannot be navigated; the call is what is under test.
    Object.defineProperty(window, "location", {
      value: { ...window.location, assign },
      writable: true,
    });
    const t = fake({
      youtubeAvailability: vi
        .fn()
        .mockResolvedValue({ configured: true, redirect_uri: "/cb" }),
      youtubeConsentUrl: consent,
    });
    show(<Destinations />, t);

    await userEvent.click(
      await screen.findByRole("button", { name: "YouTube 계정 연결" }),
    );
    await waitFor(() => expect(consent).toHaveBeenCalled());
    expect(assign).toHaveBeenCalledWith(
      "https://accounts.google.com/o/oauth2/v2/auth?state=s",
    );
  });

  it("disconnects a channel and refreshes the list", async () => {
    const disconnect = vi.fn().mockResolvedValue(undefined);
    const list = vi.fn().mockResolvedValueOnce([ACCOUNT]).mockResolvedValue([]);
    const t = fake({
      youtubeAvailability: vi
        .fn()
        .mockResolvedValue({ configured: true, redirect_uri: "/cb" }),
      listYoutubeAccounts: list,
      disconnectYoutubeAccount: disconnect,
    });
    show(<Destinations />, t);

    await userEvent.click(
      await screen.findByRole("button", { name: "연결 해제" }),
    );
    expect(disconnect).toHaveBeenCalledWith("y1");
    await waitFor(() =>
      expect(screen.getByText("연결된 채널이 없습니다")).toBeInTheDocument(),
    );
  });

  it("creates a broadcast against a connected channel instead of a stream key", async () => {
    const created = vi.fn().mockResolvedValue({});
    const t = fake({
      listMedia: vi.fn().mockResolvedValue([READY_MEDIA]),
      listYoutubeAccounts: vi.fn().mockResolvedValue([ACCOUNT]),
      createBroadcast: created,
    });
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      t,
    );

    await userEvent.click(
      await screen.findByRole("button", { name: "+ set.mp4" }),
    );
    await userEvent.selectOptions(
      screen.getByLabelText("송출 방법"),
      "youtube_account",
    );
    expect(
      await screen.findByText(/COLORISTE 채널에 YouTube 라이브가 생성되고/),
    ).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: /^방송 만들기$/ }),
    );

    await waitFor(() => expect(created).toHaveBeenCalled());
    const sent = created.mock.calls[0]?.[0];
    expect(sent.youtube_account_id).toBe("y1");
    expect(sent.destination_id).toBe("");
  });

  it("warns when a provider is chosen that has nothing to send to", async () => {
    const t = fake({
      listMedia: vi.fn().mockResolvedValue([READY_MEDIA]),
      listYoutubeAccounts: vi.fn().mockResolvedValue([]),
    });
    show(
      <BroadcastForm onDone={() => undefined} onCancel={() => undefined} />,
      t,
    );

    await userEvent.click(
      await screen.findByRole("button", { name: "+ set.mp4" }),
    );
    await userEvent.selectOptions(
      screen.getByLabelText("송출 방법"),
      "youtube_account",
    );
    expect(
      screen.getByText(/연결된 YouTube 계정이 없습니다/),
    ).toBeInTheDocument();
    // Nothing to send to means nothing to save.
    expect(
      screen.getByRole("button", { name: /^방송 만들기$/ }),
    ).toBeDisabled();
  });
});

describe("what the dashboard says about YouTube", () => {
  /** A status confirmed just now, which is what every case below assumes. */
  function justNow() {
    return new Date().toISOString();
  }

  function running(youtube: Record<string, unknown>) {
    // A status is only worth stating while it is fresh, so a fixture that sets
    // one and no time is describing a row nobody could confirm. Every case
    // that means "YouTube says this, now" gets a current time; the staleness
    // cases below override it on purpose.
    const yt =
      youtube.status !== undefined && youtube.checked_at === undefined
        ? { ...youtube, checked_at: justNow() }
        : youtube;
    return fake({
      dashboard: vi.fn().mockResolvedValue({
        plan_label: "Business",
        active: 1,
        allowed: 3,
        broadcasts: [
          broadcast({
            desired_state: "running",
            runtime_state: "RUNNING",
            uptime_secs: 60,
            bytes_sent: 1_000_000,
            youtube: yt,
          }),
        ],
      } satisfies Dashboard),
    });
  }

  it("does not say a broadcast is live on YouTube because FFmpeg is running", async () => {
    show(
      <CloudDashboard />,
      running({
        account_id: "y1",
        broadcast_id: "bcast-1",
        stream_id: "stream-1",
        status: "waiting_for_ingest",
      }),
    );

    // This used to read 송출 중, from FFmpeg alone, which is the whole fault:
    // the customer saw a success here while YouTube showed 예정 중. The
    // headline now follows the thing being sent to, and still says what the
    // encoder is doing — side by side, neither standing in for the other.
    expect(await screen.findByText("연결 중")).toBeInTheDocument();
    expect(screen.queryByText("송출 중")).not.toBeInTheDocument();
    expect(screen.getByTestId("youtube-status")).toHaveTextContent(
      "YouTube 연결 대기",
    );
    expect(screen.queryByText("YouTube 라이브")).not.toBeInTheDocument();
  });

  it("says YouTube 시작 대기 for a broadcast parked in the monitor preview", async () => {
    // The state the reported fault actually lands in: YouTube has the video,
    // the watch page has nothing, and nobody is going to press Go Live.
    show(
      <CloudDashboard />,
      running({
        account_id: "y1",
        broadcast_id: "bcast-1",
        stream_id: "stream-1",
        status: "testing",
      }),
    );

    expect(await screen.findByText("YouTube 시작 대기")).toBeInTheDocument();
    expect(screen.queryByText("송출 중")).not.toBeInTheDocument();
    expect(screen.getByTestId("youtube-status")).toHaveTextContent(
      "YouTube 미리보기 (시작 대기)",
    );
  });

  it("says 확인 불가 rather than a success when YouTube has not answered", async () => {
    show(
      <CloudDashboard />,
      running({
        account_id: "y1",
        broadcast_id: "bcast-1",
        stream_id: "stream-1",
      }),
    );

    expect(await screen.findByText("확인 불가")).toBeInTheDocument();
    expect(screen.queryByText("송출 중")).not.toBeInTheDocument();
  });

  it("stops claiming 방송 중 once the live answer is too old to vouch for", async () => {
    // YouTube said live, and then nothing could reach YouTube again. The
    // encoder is still sending, so this must not read as a failure — but it
    // must stop reading as a confirmed broadcast, which is the same lie as the
    // original fault one step removed.
    show(
      <CloudDashboard />,
      running({
        account_id: "y1",
        broadcast_id: "bcast-1",
        stream_id: "stream-1",
        status: "live",
        checked_at: new Date(Date.now() - 40 * 60 * 1000).toISOString(),
      }),
    );

    expect(await screen.findByText("확인 불가")).toBeInTheDocument();
    expect(screen.queryByText("방송 중")).not.toBeInTheDocument();
    expect(screen.queryByText("송출 중")).not.toBeInTheDocument();
  });

  it("keeps saying 방송 중 while the live answer is still fresh", async () => {
    // The other half of the same rule: a working broadcast must not be made to
    // look doubtful by a watch that is simply between polls.
    show(
      <CloudDashboard />,
      running({
        account_id: "y1",
        broadcast_id: "bcast-1",
        stream_id: "stream-1",
        status: "live",
        checked_at: new Date(Date.now() - 4 * 60 * 1000).toISOString(),
      }),
    );

    expect(await screen.findByText("방송 중")).toBeInTheDocument();
    expect(screen.queryByText("확인 불가")).not.toBeInTheDocument();
  });

  it("does not vouch for a status that arrived with no time behind it", async () => {
    // A row written by a build from before the status was timestamped.
    show(
      <CloudDashboard />,
      running({
        account_id: "y1",
        broadcast_id: "bcast-1",
        stream_id: "stream-1",
        status: "live",
        checked_at: null,
      }),
    );

    expect(await screen.findByText("확인 불가")).toBeInTheDocument();
  });

  it("still says 송출 중 for a pasted key, where FFmpeg is the only truth there is", async () => {
    // No connected channel to ask, so the encoder's state is the answer. The
    // fix must not make a working pasted-key broadcast look uncertain.
    show(<CloudDashboard />, running({}));

    expect(await screen.findByText("송출 중")).toBeInTheDocument();
  });

  it("says 라이브 only when YouTube says so", async () => {
    show(
      <CloudDashboard />,
      running({
        account_id: "y1",
        broadcast_id: "bcast-1",
        stream_id: "stream-1",
        status: "live",
      }),
    );
    expect(await screen.findByTestId("youtube-status")).toHaveTextContent(
      "YouTube 라이브",
    );
    expect(
      screen.getByText(/채널에 방송이 나가고 있습니다/),
    ).toBeInTheDocument();
  });

  it("tells a pasted-key broadcast that nobody will press 실시간 시작 for it", async () => {
    show(<CloudDashboard />, running({}));

    expect(await screen.findByTestId("provider")).toHaveTextContent(
      "수동 RTMPS",
    );
    expect(screen.queryByTestId("youtube-status")).not.toBeInTheDocument();
    expect(screen.getByText(/실시간 시작/)).toBeInTheDocument();
  });

  it("shows a YouTube API failure where it can be read", async () => {
    show(
      <CloudDashboard />,
      running({
        account_id: "y1",
        status: "error",
        last_error: "liveBroadcasts.insert HTTP 403 (liveStreamingNotEnabled)",
      }),
    );
    expect(
      await screen.findByText(/liveStreamingNotEnabled/),
    ).toBeInTheDocument();
  });
});

describe("signing up", () => {
  /** Fill in a valid signup, leaving whichever field a test wants to break. */
  async function fillIn(
    over: Partial<
      Record<"name" | "email" | "phone" | "password" | "confirmation", string>
    > = {},
  ) {
    await userEvent.type(screen.getByLabelText("이름"), over.name ?? "홍길동");
    await userEvent.type(
      screen.getByLabelText("이메일"),
      over.email ?? "new@example.com",
    );
    await userEvent.type(
      screen.getByLabelText("휴대폰 번호"),
      over.phone ?? "010-1234-5678",
    );
    await userEvent.type(
      screen.getByLabelText("비밀번호"),
      over.password ?? "correct-horse-battery",
    );
    await userEvent.type(
      screen.getByLabelText("비밀번호 확인"),
      over.confirmation ?? "correct-horse-battery",
    );
  }

  async function toSignup() {
    await userEvent.click(screen.getByRole("button", { name: /회원가입/ }));
  }

  function agree() {
    return userEvent.click(screen.getByLabelText(/동의합니다/));
  }

  it("asks only for an email and a password when signing in", () => {
    show(<SignIn onSignedIn={() => undefined} />, fake());

    expect(screen.getByLabelText("이메일")).toBeInTheDocument();
    expect(screen.getByLabelText("비밀번호")).toBeInTheDocument();
    // Nothing a returning user does not need.
    expect(screen.queryByLabelText("이름")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("비밀번호 확인")).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/동의합니다/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "로그인" })).toBeInTheDocument();
    // The browser is told this is an existing password, so it offers the saved one.
    expect(screen.getByLabelText("비밀번호")).toHaveAttribute(
      "autocomplete",
      "current-password",
    );
  });

  it("shows all four fields and the agreement when signing up", async () => {
    show(<SignIn onSignedIn={() => undefined} />, fake());
    await toSignup();

    expect(screen.getByText("247streams 시작하기")).toBeInTheDocument();
    expect(
      screen.getByText(/24시간 YouTube 라이브를 클라우드에서 운영하세요/),
    ).toBeInTheDocument();
    for (const label of ["이름", "이메일", "비밀번호", "비밀번호 확인"]) {
      expect(screen.getByLabelText(label)).toBeInTheDocument();
    }
    expect(screen.getByLabelText(/동의합니다/)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "무료로 시작하기" }),
    ).toBeInTheDocument();
    expect(screen.getByText("10자 이상")).toBeInTheDocument();

    // A new password, twice, so no manager offers the old one.
    expect(screen.getByLabelText("비밀번호")).toHaveAttribute(
      "autocomplete",
      "new-password",
    );
    expect(screen.getByLabelText("비밀번호 확인")).toHaveAttribute(
      "autocomplete",
      "new-password",
    );
    // And the two documents are reachable before agreeing to them.
    expect(screen.getByRole("link", { name: "이용약관" })).toHaveAttribute(
      "href",
      "/terms",
    );
    expect(
      screen.getByRole("link", { name: "개인정보처리방침" }),
    ).toHaveAttribute("href", "/privacy");
  });

  it("sends the name, the email, one password and the phone", async () => {
    const register = vi.fn().mockResolvedValue({
      id: "u1",
      email: "new@example.com",
      plan_id: "basic",
      name: "홍길동",
    });
    const onSignedIn = vi.fn();
    show(<SignIn onSignedIn={onSignedIn} />, fake({ register }));
    await toSignup();
    await fillIn({ name: "  홍길동  " });
    await agree();
    await userEvent.click(
      screen.getByRole("button", { name: "무료로 시작하기" }),
    );

    await waitFor(() => expect(register).toHaveBeenCalled());
    // Trimmed, and the password sent once — a confirmation on the wire is one
    // more copy of it in one more log.
    expect(register).toHaveBeenCalledWith(
      "홍길동",
      "new@example.com",
      "correct-horse-battery",
      "010-1234-5678",
    );
    expect(register.mock.calls[0]).toHaveLength(4);
    await waitFor(() => expect(onSignedIn).toHaveBeenCalled());
  });

  it("does not ask the server about a password that does not match itself", async () => {
    const register = vi.fn();
    show(<SignIn onSignedIn={() => undefined} />, fake({ register }));
    await toSignup();
    await fillIn({ confirmation: "correct-horse-batter" });
    await agree();
    await userEvent.click(
      screen.getByRole("button", { name: "무료로 시작하기" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "비밀번호가 일치하지 않습니다.",
    );
    expect(register).not.toHaveBeenCalled();
  });

  it("refuses a short password, a missing name and an unchecked agreement", async () => {
    const register = vi.fn();
    const cases: [Parameters<typeof fillIn>[0], boolean, string][] = [
      [{ name: " " }, true, "이름을 입력해주세요."],
      [
        { password: "짧아요", confirmation: "짧아요" },
        true,
        "비밀번호는 10자 이상이어야 합니다.",
      ],
      [{ email: "not-an-email" }, true, "올바른 이메일 주소를 입력해주세요."],
      [{ phone: "1234" }, true, "휴대폰 번호를 확인해주세요."],
      [{}, false, "이용약관 및 개인정보처리방침에 동의해주세요."],
    ];

    for (const [over, shouldAgree, message] of cases) {
      const { unmount } = show(
        <SignIn onSignedIn={() => undefined} />,
        fake({ register }),
      );
      await toSignup();
      await fillIn(over);
      if (shouldAgree) await agree();
      await userEvent.click(
        screen.getByRole("button", { name: "무료로 시작하기" }),
      );

      expect(await screen.findByRole("alert")).toHaveTextContent(message);
      expect(register).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("shows the server's own words when the email is taken", async () => {
    const register = vi
      .fn()
      .mockRejectedValue(new Error("이미 사용 중인 이메일입니다"));
    show(<SignIn onSignedIn={() => undefined} />, fake({ register }));
    await toSignup();
    await fillIn();
    await agree();
    await userEvent.click(
      screen.getByRole("button", { name: "무료로 시작하기" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "이미 사용 중인 이메일입니다",
    );
    // The name and the email stay as typed — retyping them is the last thing
    // anybody wants after a failure. The passwords do not.
    expect(screen.getByLabelText("이름")).toHaveValue("홍길동");
    expect(screen.getByLabelText("이메일")).toHaveValue("new@example.com");
    expect(screen.getByLabelText("비밀번호")).toHaveValue("");
    expect(screen.getByLabelText("비밀번호 확인")).toHaveValue("");
  });

  it("cannot be submitted twice while the first attempt is in flight", async () => {
    let release: (me: unknown) => void = () => undefined;
    const register = vi
      .fn()
      .mockImplementation(() => new Promise((r) => (release = r)));
    const onSignedIn = vi.fn();
    show(<SignIn onSignedIn={onSignedIn} />, fake({ register }));
    await toSignup();
    await fillIn();
    await agree();

    const button = screen.getByRole("button", { name: "무료로 시작하기" });
    await userEvent.click(button);
    expect(
      await screen.findByRole("button", { name: "계정 만드는 중…" }),
    ).toBeDisabled();

    // A second click, and an Enter in the form for good measure.
    await userEvent.click(
      screen.getByRole("button", { name: "계정 만드는 중…" }),
    );
    await userEvent.type(screen.getByLabelText("이메일"), "{Enter}");
    expect(register).toHaveBeenCalledTimes(1);

    // Let it finish inside the test, so the state it settles into is asserted
    // rather than landing after the tree has been torn down.
    release({
      id: "u1",
      email: "new@example.com",
      plan_id: "basic",
      name: "홍길동",
    });
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1));
  });

  it("carries nothing from one mode into the other", async () => {
    const login = vi
      .fn()
      .mockResolvedValue({ id: "u1", email: "a@b.com", plan_id: "basic" });
    show(<SignIn onSignedIn={() => undefined} />, fake({ login }));

    await toSignup();
    await fillIn();
    await agree();
    // Back to signing in, and back again.
    await userEvent.click(screen.getByRole("button", { name: /로그인$/ }));
    expect(screen.queryByLabelText("비밀번호 확인")).not.toBeInTheDocument();
    // The email is kept — it is the same person — but no password is.
    expect(screen.getByLabelText("비밀번호")).toHaveValue("");

    await toSignup();
    expect(screen.getByLabelText("이름")).toHaveValue("");
    expect(screen.getByLabelText("비밀번호 확인")).toHaveValue("");
    // Agreement is not remembered across a mode switch: it has to be given.
    expect(screen.getByLabelText(/동의합니다/)).not.toBeChecked();
  });

  it("signs an existing account in with just the two fields", async () => {
    // The account on the live server has no name; nothing here may require one.
    const login = vi.fn().mockResolvedValue({
      id: "u1",
      email: "owner@example.com",
      plan_id: "business",
      name: null,
    });
    const onSignedIn = vi.fn();
    show(<SignIn onSignedIn={onSignedIn} />, fake({ login }));

    await userEvent.type(screen.getByLabelText("이메일"), "owner@example.com");
    await userEvent.type(
      screen.getByLabelText("비밀번호"),
      "correct-horse-battery",
    );
    await userEvent.click(screen.getByRole("button", { name: "로그인" }));

    await waitFor(() =>
      expect(login).toHaveBeenCalledWith(
        "owner@example.com",
        "correct-horse-battery",
      ),
    );
    await waitFor(() => expect(onSignedIn).toHaveBeenCalled());
  });
});

describe("the documents signup links to", () => {
  it("answers on both paths and nowhere else", () => {
    expect(legalPageFor("/terms")).toBe("terms");
    expect(legalPageFor("/terms/")).toBe("terms");
    expect(legalPageFor("/privacy")).toBe("privacy");
    expect(legalPageFor("/")).toBeNull();
    expect(legalPageFor("/termsandconditions")).toBeNull();
  });

  it("shows the full terms, with its effective date", () => {
    render(<LegalPage which="terms" />);
    expect(screen.getByText(/시행일:/)).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "제7조 (해지와 환불)" }),
    ).toBeInTheDocument();
    // No operator detail is invented: only the fields that are filled in print.
    expect(screen.queryByText("null")).toBeNull();
  });

  it("tells the truth about what is stored", () => {
    render(<LegalPage which="privacy" />);
    expect(
      screen.getByText(/복원할 수 없는 해시 값으로만 저장/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/스트림 키\(암호화하여 저장\)/),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/youtube\.force-ssl/).length).toBeGreaterThan(0);
    // YouTube API policy III.A.2i: a contact a reviewer can actually use.
    expect(
      screen.getByRole("link", { name: "louverabe@gmail.com" }),
    ).toHaveAttribute("href", "mailto:louverabe@gmail.com");
  });
});

describe("the price list", () => {
  it("shows the three plans with the server's prices and limits", async () => {
    show(<Pricing />, fake());

    const cards = await screen.findAllByTestId("plan-card");
    expect(cards).toHaveLength(3);
    // In the server's order, which is `sort_order` and not alphabetical.
    expect(cards.map((c) => c.getAttribute("data-plan"))).toEqual([
      "basic",
      "pro",
      "business",
    ]);

    // Prices and concurrency both come from the payload. Nothing on this page
    // is allowed to know them independently.
    expect(screen.getByText("₩19,900")).toBeInTheDocument();
    expect(screen.getByText("₩39,900")).toBeInTheDocument();
    expect(screen.getByText("₩59,900")).toBeInTheDocument();
    expect(screen.getByText("동시 송출 1개")).toBeInTheDocument();
    expect(screen.getByText("동시 송출 2개")).toBeInTheDocument();
    expect(screen.getByText("동시 송출 3개")).toBeInTheDocument();
    // Storage too: per account, and per file, as the server enforces them.
    expect(
      screen.getByText("저장공간 15GB · 파일당 최대 10GB"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("저장공간 30GB · 파일당 최대 15GB"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("저장공간 60GB · 파일당 최대 20GB"),
    ).toBeInTheDocument();

    expect(screen.getByText("개인 크리에이터 / 테스트")).toBeInTheDocument();
    expect(screen.getByText("여러 채널 운영자")).toBeInTheDocument();
    expect(
      screen.getByText("전문 채널 / 다중 라이브 운영"),
    ).toBeInTheDocument();
  });

  it("renders storage limits the server changed, without this file knowing them", async () => {
    const changed = PLANS.map((p) =>
      p.id === "basic"
        ? {
            ...p,
            limits: {
              ...p.limits,
              max_storage_bytes: 12.5 * 1024 ** 3,
              max_upload_bytes: 7 * 1024 ** 3,
            },
          }
        : p,
    );
    show(<Pricing />, fake({ plans: vi.fn().mockResolvedValue(changed) }));

    expect(
      await screen.findByText("저장공간 12.5GB · 파일당 최대 7GB"),
    ).toBeInTheDocument();
  });

  it("names the CCTV source on the plan that carries it, and only there", async () => {
    show(<Pricing />, fake());

    const lines = await screen.findAllByTestId("cctv");
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line).toHaveTextContent("CCTV 트래픽 이용 가능");
    // On the Business card, because that is the plan whose payload carries it.
    expect(line.closest("[data-testid='plan-card']")).toHaveAttribute(
      "data-plan",
      "business",
    );
  });

  it("renders a price the server changed, without this file knowing the number", async () => {
    // The point of the request: a price is whatever the server says it is.
    const raised = PLANS.map((p) =>
      p.id === "basic" ? { ...p, monthly_price_krw: 24900 } : p,
    );
    show(<Pricing />, fake({ plans: vi.fn().mockResolvedValue(raised) }));

    expect(await screen.findByText("₩24,900")).toBeInTheDocument();
    expect(screen.queryByText("₩19,900")).not.toBeInTheDocument();
  });

  it("lists the common features on every plan", async () => {
    show(<Pricing />, fake());
    await screen.findAllByTestId("plan-card");

    for (const feature of [
      "24/7 클라우드 송출",
      "YouTube 계정 연결",
      "플레이리스트 방송",
      "예약 송출",
      "PC를 종료해도 계속 송출",
    ]) {
      // Once per card.
      expect(screen.getAllByText(feature)).toHaveLength(3);
    }
  });

  it("singles out Pro without shouting about it", async () => {
    show(<Pricing />, fake());
    const cards = await screen.findAllByTestId("plan-card");
    const pro = cards.find((c) => c.getAttribute("data-plan") === "pro")!;

    expect(pro).toHaveTextContent("추천");
    // Exactly one card is recommended.
    expect(screen.getAllByText("추천")).toHaveLength(1);
  });

  it("opens a checkout and touches nothing else on the way", async () => {
    // Choosing a plan asks PayApp for a payment URL and does nothing else. In
    // particular there is no transport method that could grant an entitlement,
    // and this proves the page does not reach for one.
    const t = fake();
    show(<Pricing />, t);
    await screen.findAllByTestId("plan-card");

    await userEvent.click(
      screen.getByRole("button", { name: "Business 시작하기" }),
    );

    // A checkout form, not an activation.
    expect(await screen.findByTestId("checkout-summary")).toHaveTextContent(
      "₩59,900 / 월",
    );
    expect(screen.getByLabelText("휴대폰 번호")).toBeInTheDocument();

    // The page reads the price list, the billing status and the Enterprise
    // quote, and calls nothing else — counted, so that a day when none of them
    // is a mock cannot make this pass by checking nothing. All three only read;
    // `/api/plans/enterprise` writes no row, which is why it belongs in this
    // list rather than being something the page has to earn. `startCheckout` is
    // only reached once the form is filled in and submitted, which the checkout
    // tests cover.
    expect(t.plans).toHaveBeenCalledTimes(1);
    expect(t.billingStatus).toHaveBeenCalledTimes(1);
    let checked = 0;
    for (const method of Object.keys(t) as (keyof typeof t)[]) {
      if (
        method === "plans" ||
        method === "billingStatus" ||
        method === "enterpriseQuote" ||
        method === "kind"
      )
        continue;
      const fn = t[method];
      if (typeof fn === "function" && "mock" in fn) {
        expect(fn as never).not.toHaveBeenCalled();
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(20);
  });

  it("says so when the price list cannot be loaded", async () => {
    show(
      <Pricing />,
      fake({ plans: vi.fn().mockRejectedValue(new Error("nope")) }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "요금제를 불러오지 못했습니다",
    );
  });
});

describe("the enterprise card", () => {
  it("shows the entry-level quote, every figure from the server", async () => {
    show(<Pricing />, fake());

    const card = await screen.findByTestId("enterprise-card");
    // The minimum and the rate are the server's, said before anybody types.
    expect(card).toHaveTextContent("4채널 이상 · 채널당 ₩19,000 / 월");
    expect(screen.getByTestId("enterprise-price")).toHaveTextContent("₩76,000");
    // And what 4 channels actually allows, read out of the quote's limits.
    expect(screen.getByTestId("enterprise-concurrency")).toHaveTextContent(
      "동시 송출 4개",
    );
    expect(screen.getByTestId("enterprise-storage")).toHaveTextContent(
      "저장공간 80GB · 파일당 최대 20GB",
    );
    expect(screen.getByTestId("enterprise-cctv")).toBeInTheDocument();
  });

  it("re-asks the server for the price when the count changes", async () => {
    // The figure is deliberately not 7 × 19,000. Nothing on the page is allowed
    // to know the rate, so whatever the server answers is what must appear —
    // and a formula would get this wrong.
    const t = fake({
      enterpriseQuote: vi.fn((channels?: number) =>
        Promise.resolve(
          channels === 7
            ? quote(7, { monthly_price_krw: 123456 })
            : quote(channels ?? 4),
        ),
      ),
    });
    show(<Pricing />, t);
    await screen.findByTestId("enterprise-card");

    const input = screen.getByLabelText("채널 갯수");
    await userEvent.clear(input);
    await userEvent.type(input, "7");

    await waitFor(() =>
      expect(screen.getByTestId("enterprise-price")).toHaveTextContent(
        "₩123,456",
      ),
    );
    expect(t.enterpriseQuote).toHaveBeenCalledWith(7);
  });

  it("will not quote below the minimum, and does not ask", async () => {
    const t = fake();
    show(<Pricing />, t);
    await screen.findByTestId("enterprise-card");
    (t.enterpriseQuote as ReturnType<typeof vi.fn>).mockClear();

    const input = screen.getByLabelText("채널 갯수");
    await userEvent.clear(input);
    await userEvent.type(input, "3");

    expect(await screen.findByTestId("enterprise-note")).toHaveTextContent(
      "엔터프라이즈는 4채널부터입니다",
    );
    expect(screen.getByTestId("enterprise-price")).toHaveTextContent("—");
    expect(
      screen.getByRole("button", { name: "엔터프라이즈 시작하기" }),
    ).toBeDisabled();
    // The server is the one that refuses; this is only so the customer is not
    // refused to find out. No request for a size that cannot be bought.
    await waitFor(() => expect(t.enterpriseQuote).not.toHaveBeenCalled());
  });

  it("sends the count, and no amount, to start the payment", async () => {
    const t = fake({
      startEnterpriseCheckout: vi
        .fn()
        .mockResolvedValue({ payurl: "https://payapp.example/x" }),
    });
    show(<Pricing />, t);
    await screen.findByTestId("enterprise-card");

    const input = screen.getByLabelText("채널 갯수");
    await userEvent.clear(input);
    await userEvent.type(input, "6");
    await waitFor(() =>
      expect(screen.getByTestId("enterprise-price")).toHaveTextContent(
        "₩114,000",
      ),
    );

    await userEvent.click(
      screen.getByRole("button", { name: "엔터프라이즈 시작하기" }),
    );
    // The same checkout as any plan: it collects a phone number and nothing else.
    expect(await screen.findByTestId("checkout-summary")).toHaveTextContent(
      "₩114,000 / 월",
    );
    await userEvent.type(screen.getByLabelText("휴대폰 번호"), "01012345678");
    await userEvent.click(
      screen.getByRole("button", { name: "정기결제 시작" }),
    );

    await waitFor(() =>
      expect(t.startEnterpriseCheckout).toHaveBeenCalledWith(6, "01012345678"),
    );
  });

  it("is simply not there when there is no quote to be had", async () => {
    // The desktop build, where nothing is on sale, arrives here as a rejection.
    show(
      <Pricing />,
      fake({ enterpriseQuote: vi.fn().mockRejectedValue(new Error("nope")) }),
    );
    await screen.findAllByTestId("plan-card");
    expect(screen.queryByTestId("enterprise-card")).not.toBeInTheDocument();
  });
});

describe("what the dashboard says about the plan", () => {
  function dashboard(over: Partial<Dashboard>) {
    return fake({
      dashboard: vi.fn().mockResolvedValue({
        plan_label: "요금제 없음",
        active: 0,
        allowed: 0,
        broadcasts: [],
        ...over,
      } satisfies Dashboard),
    });
  }

  it("tells an unsubscribed account what to do, and offers the price list", async () => {
    const onSeePricing = vi.fn();
    show(
      <CloudDashboard onSeePricing={onSeePricing} />,
      dashboard({ subscribed: false, plan_id: "none" }),
    );

    const banner = await screen.findByTestId("no-subscription-banner");
    expect(banner).toHaveTextContent("현재 활성화된 요금제가 없습니다.");
    expect(banner).toHaveTextContent(
      "방송을 시작하려면 요금제를 선택해주세요.",
    );
    expect(screen.getByTestId("plan-label")).toHaveTextContent("요금제 없음");

    await userEvent.click(screen.getByRole("button", { name: "요금제 보기" }));
    expect(onSeePricing).toHaveBeenCalled();
  });

  it("shows a paid account its plan and its slots, with no banner", async () => {
    show(
      <CloudDashboard />,
      dashboard({
        plan_label: "Pro",
        allowed: 2,
        active: 0,
        subscribed: true,
        plan_id: "pro",
      }),
    );

    expect(await screen.findByTestId("plan-label")).toHaveTextContent("Pro");
    expect(screen.getByTestId("slots")).toHaveTextContent("0 / 2");
    expect(
      screen.queryByTestId("no-subscription-banner"),
    ).not.toBeInTheDocument();
  });

  it("treats a payload from an older server as subscribed", async () => {
    // `subscribed` is additive. Absent must not blank out a working account.
    show(
      <CloudDashboard />,
      dashboard({ plan_label: "Business", allowed: 3, active: 1 }),
    );
    expect(await screen.findByTestId("plan-label")).toHaveTextContent(
      "Business",
    );
    expect(
      screen.queryByTestId("no-subscription-banner"),
    ).not.toBeInTheDocument();
  });

  it("shows the server's concurrency refusal as it was written", async () => {
    const t = fake({
      dashboard: vi.fn().mockResolvedValue({
        plan_label: "Basic",
        active: 1,
        allowed: 1,
        subscribed: true,
        plan_id: "basic",
        broadcasts: [broadcast()],
      } satisfies Dashboard),
      startBroadcast: vi
        .fn()
        .mockRejectedValue(
          new Error(
            "Basic 요금제에서는 동시에 1개의 방송을 송출할 수 있습니다",
          ),
        ),
    });
    show(<CloudDashboard />, t);

    await userEvent.click(await screen.findByRole("button", { name: "시작" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Basic 요금제에서는 동시에 1개의 방송을 송출할 수 있습니다",
    );
  });
});

describe("starting a PayApp subscription", () => {
  async function openCheckout(t: Transport, plan = "Pro") {
    show(<Pricing />, t);
    await screen.findAllByTestId("plan-card");
    await userEvent.click(
      screen.getByRole("button", { name: `${plan} 시작하기` }),
    );
  }

  it("asks for the one thing PayApp needs and shows what is being bought", async () => {
    await openCheckout(fake());

    const summary = await screen.findByTestId("checkout-summary");
    expect(summary).toHaveTextContent("Pro");
    expect(summary).toHaveTextContent("₩39,900 / 월");
    expect(summary).toHaveTextContent("2개");
    expect(screen.getByLabelText("휴대폰 번호")).toBeInTheDocument();
    // Nowhere for a card number: that is PayApp's page, not ours.
    expect(screen.queryByLabelText(/카드/)).not.toBeInTheDocument();
    expect(
      screen.getByText(/카드 정보는 PayApp 결제창에서 직접 입력/),
    ).toBeInTheDocument();
  });

  it("sends the plan and the phone number, and no amount at all", async () => {
    const startCheckout = vi.fn().mockResolvedValue({
      payurl: "https://payapp.kr/pay/1",
      billing_id: "b1",
      plan_id: "pro",
      amount_krw: 39900,
    });
    const assign = vi.fn();
    Object.defineProperty(window, "location", {
      value: { ...window.location, assign },
      writable: true,
    });

    await openCheckout(fake({ startCheckout }));
    await userEvent.type(screen.getByLabelText("휴대폰 번호"), "010-1234-5678");
    await userEvent.click(
      screen.getByRole("button", { name: "정기결제 시작" }),
    );

    await waitFor(() => expect(startCheckout).toHaveBeenCalled());
    // Two arguments, neither of them a price: the server reads that from its own
    // plans table.
    expect(startCheckout).toHaveBeenCalledWith("pro", "01012345678");
    expect(startCheckout.mock.calls[0]).toHaveLength(2);
    // And the browser goes to PayApp's URL, not to anything of ours.
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith("https://payapp.kr/pay/1"),
    );
  });

  it("does not call the server for a number that could not receive the link", async () => {
    const startCheckout = vi.fn();
    await openCheckout(fake({ startCheckout }));

    for (const bad of ["123", "0212345678", "010123456789"]) {
      await userEvent.clear(screen.getByLabelText("휴대폰 번호"));
      await userEvent.type(screen.getByLabelText("휴대폰 번호"), bad);
      await userEvent.click(
        screen.getByRole("button", { name: "정기결제 시작" }),
      );
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "휴대폰 번호를 확인해주세요",
      );
      expect(startCheckout).not.toHaveBeenCalled();
    }
  });

  it("shows the server's refusal rather than pretending it worked", async () => {
    const startCheckout = vi
      .fn()
      .mockRejectedValue(
        new Error("현재 구독을 해지한 후 요금제를 변경할 수 있습니다."),
      );
    await openCheckout(fake({ startCheckout }));
    await userEvent.type(screen.getByLabelText("휴대폰 번호"), "01012345678");
    await userEvent.click(
      screen.getByRole("button", { name: "정기결제 시작" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "현재 구독을 해지한 후",
    );
    // Still on the form, so the number does not have to be retyped.
    expect(screen.getByLabelText("휴대폰 번호")).toHaveValue("01012345678");
  });

  it("says so instead of offering a checkout a server cannot take", async () => {
    await openCheckout(
      fake({
        billingStatus: vi
          .fn()
          .mockResolvedValue({ ...NO_BILLING, configured: false }),
      }),
    );
    expect(await screen.findByTestId("checkout-unavailable")).toHaveTextContent(
      "결제 시스템을 준비 중입니다.",
    );
  });

  it("refuses a second registration while PayApp already holds one", async () => {
    // §14. Two registrations would be two charges a month.
    const startCheckout = vi.fn();
    const t = fake({
      billingStatus: vi.fn().mockResolvedValue(paidBilling()),
      startCheckout,
    });
    show(<Pricing />, t);

    expect(await screen.findByTestId("already-subscribed")).toHaveTextContent(
      "현재 구독을 해지한 후",
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Business 시작하기" }),
    );
    expect(await screen.findByTestId("checkout-unavailable")).toHaveTextContent(
      "현재 구독을 해지한 후",
    );
    expect(startCheckout).not.toHaveBeenCalled();
  });
});

describe("coming back from PayApp", () => {
  it("is the path PayApp returns to, and nothing else", () => {
    expect(isBillingComplete("/billing/complete")).toBe(true);
    expect(isBillingComplete("/billing/complete/")).toBe(true);
    expect(isBillingComplete("/billing")).toBe(false);
    expect(isBillingComplete("/")).toBe(false);
  });

  it("says it is checking, and does not claim success from having been loaded", async () => {
    // §11: the return URL is a browser navigation. It is not evidence.
    const billingStatus = vi.fn().mockResolvedValue({
      ...NO_BILLING,
      subscription: billing({
        status: "pending",
        activated_at: null,
        last_paid_at: null,
      }),
    });
    show(<BillingComplete />, fake({ billingStatus }));

    expect(
      await screen.findByTestId("billing-complete-waiting"),
    ).toHaveTextContent("결제 결과를 확인하고 있습니다.");
    expect(screen.queryByText(/결제가 완료되었습니다/)).not.toBeInTheDocument();
    await waitFor(() => expect(billingStatus).toHaveBeenCalled());
  });

  it("says done, and which plan, once the server has verified the payment", async () => {
    show(
      <BillingComplete />,
      fake({ billingStatus: vi.fn().mockResolvedValue(paidBilling()) }),
    );

    expect(
      await screen.findByTestId("billing-complete-done"),
    ).toHaveTextContent("결제가 완료되었습니다.");
    expect(screen.getByText("Pro")).toBeInTheDocument();
    expect(screen.getByText(/동시 송출 2개/)).toBeInTheDocument();
  });

  it("stops waiting rather than spinning for ever", async () => {
    const billingStatus = vi.fn().mockResolvedValue(NO_BILLING);
    show(<BillingComplete />, fake({ billingStatus }));
    await screen.findByTestId("billing-complete-waiting");

    // The user can leave; the payment is not lost by doing so.
    await userEvent.click(
      screen.getByRole("button", { name: "기다리지 않고 나가기" }),
    );
    expect(
      await screen.findByTestId("billing-complete-slow"),
    ).toHaveTextContent("결제 확인이 지연되고 있습니다.");
  });
});

describe("the subscription panel", () => {
  it("shows the plan, the state, the amount and the provider", async () => {
    show(
      <BillingPanel />,
      fake({ billingStatus: vi.fn().mockResolvedValue(paidBilling()) }),
    );

    expect(await screen.findByText("Pro")).toBeInTheDocument();
    expect(screen.getByText("구독 중")).toBeInTheDocument();
    expect(screen.getByText("₩39,900 / 월")).toBeInTheDocument();
    expect(screen.getByText("PayApp")).toBeInTheDocument();
  });

  it("offers the price list, not a cancellation, when there is nothing to cancel", async () => {
    const onSeePricing = vi.fn();
    show(<BillingPanel onSeePricing={onSeePricing} />, fake());

    // Both rows: no plan, and no subscription behind it.
    expect(await screen.findAllByText("미구독")).toHaveLength(2);
    expect(
      screen.queryByRole("button", { name: "구독 해지" }),
    ).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "요금제 보기" }));
    expect(onSeePricing).toHaveBeenCalled();
  });

  it("says what cancelling does before doing it", async () => {
    // The confirmation has to say what actually happens: the paid features stop
    // at once. It used to promise the rest of the paid month, which the server
    // no longer honours.
    const cancelBilling = vi
      .fn()
      .mockResolvedValue(billing({ status: "cancelled" }));
    show(
      <BillingPanel />,
      fake({
        billingStatus: vi.fn().mockResolvedValue(paidBilling()),
        cancelBilling,
      }),
    );

    await userEvent.click(
      await screen.findByRole("button", { name: "구독 해지" }),
    );
    expect(
      screen.getByText(
        /자동결제가 해지되며 247streams 유료 기능을 즉시 사용할 수 없게 됩니다/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/이미 결제한 기간까지는 그대로 사용할 수 있습니다/),
    ).not.toBeInTheDocument();
    expect(cancelBilling).not.toHaveBeenCalled();

    // And it can be backed out of.
    await userEvent.click(screen.getByRole("button", { name: "유지하기" }));
    expect(cancelBilling).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "구독 해지" }),
    ).toBeInTheDocument();
  });

  it("cancels once confirmed, and then shows no plan at all", async () => {
    // Test J. After the cancellation the panel asks the server again, and what
    // comes back is 미구독 / 해지됨. The Pro card must not survive the refresh —
    // a screen that still says Pro is a screen that is lying about what the
    // account can do.
    const cancelBilling = vi
      .fn()
      .mockResolvedValue(billing({ status: "cancelled" }));
    const cancelledStatus = {
      ...NO_BILLING,
      subscription: billing({
        status: "cancelled",
        cancelled_at: "2026-09-27 13:00:00",
      }),
    };
    const billingStatus = vi
      .fn()
      .mockResolvedValueOnce(paidBilling())
      .mockResolvedValue(cancelledStatus);
    show(<BillingPanel />, fake({ billingStatus, cancelBilling }));

    await userEvent.click(
      await screen.findByRole("button", { name: "구독 해지" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "해지하기" }));

    await waitFor(() => expect(cancelBilling).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("cancel-done")).toHaveTextContent(
      "유료 기능은 사용할 수 없습니다",
    );
    expect(await screen.findByText("미구독")).toBeInTheDocument();
    expect(screen.getByText("해지됨")).toBeInTheDocument();
    expect(screen.queryByText("Pro")).not.toBeInTheDocument();
    // And there is nothing left to cancel.
    expect(
      screen.queryByRole("button", { name: "구독 해지" }),
    ).not.toBeInTheDocument();
  });

  it("does not promise a period of use after cancelling", async () => {
    // The paid period is still recorded — the server writes it from the payment
    // notification — but it is not an entitlement any more, so it is not shown as
    // one.
    show(
      <BillingPanel />,
      fake({
        billingStatus: vi
          .fn()
          .mockResolvedValue(paidBilling({ current_period_end: "2099-12-31" })),
      }),
    );
    expect(await screen.findByText("Pro")).toBeInTheDocument();
    expect(screen.queryByText(/2099-12-31까지/)).not.toBeInTheDocument();
    expect(screen.queryByText("이용 기간")).not.toBeInTheDocument();
  });

  it("explains a first payment that has not been approved yet", async () => {
    show(
      <BillingPanel />,
      fake({
        billingStatus: vi.fn().mockResolvedValue({
          ...NO_BILLING,
          subscription: billing({
            status: "pending",
            activated_at: null,
            last_paid_at: null,
          }),
        }),
      }),
    );
    expect(await screen.findByText("결제 대기")).toBeInTheDocument();
    expect(
      screen.getByText(/첫 결제가 아직 승인되지 않았습니다/),
    ).toBeInTheDocument();
    // Unsubscribed, because a pending payment grants nothing.
    expect(screen.getByText("미구독")).toBeInTheDocument();
  });

  it("reports a failed renewal without saying the service has stopped", async () => {
    show(
      <BillingPanel />,
      fake({
        billingStatus: vi
          .fn()
          .mockResolvedValue(paidBilling({ status: "payment_failed" })),
      }),
    );
    expect(await screen.findByText("결제 실패")).toBeInTheDocument();
    expect(screen.getByText(/기존 이용은 계속 유지됩니다/)).toBeInTheDocument();
    expect(screen.getByText("Pro")).toBeInTheDocument();
  });
});

describe("browsing the cameras", () => {
  const CAMS = [
    {
      id: "c-de",
      region: "US",
      provider: "DelDOT (Delaware)",
      name: "I-95 at Christiana",
      url: "https://93.184.216.34/de/1.m3u8",
      active: true,
      checked_ok: true,
    },
    {
      id: "c-de2",
      region: "US",
      provider: "DelDOT (Delaware)",
      name: "SR-1 at Dover",
      url: "https://93.184.216.34/de/2.m3u8",
      active: true,
      checked_ok: true,
    },
    {
      id: "c-va",
      region: "US",
      provider: "VDOT (Virginia)",
      name: "I-64 AT PARHAM",
      url: "https://93.184.216.34/va/1.m3u8",
      active: true,
      checked_ok: true,
    },
  ];

  function onBusiness(over: Partial<Transport> = {}) {
    return fake({
      subscription: vi.fn().mockResolvedValue({
        user_id: "u-1",
        plan_id: "business",
        plan_label: "Business",
        status: "active",
        limits: {},
        active: true,
        cctv_enabled: true,
      } satisfies Subscription),
      listCctvSources: vi.fn().mockResolvedValue(CAMS),
      ...over,
    });
  }

  it("does not fetch the catalogue for an account without the plan", async () => {
    const list = vi.fn().mockResolvedValue(CAMS);
    const t = fake({ listCctvSources: list });
    show(<CameraGallery />, t);

    expect(await screen.findByTestId("gallery-upsell")).toHaveTextContent(
      "Business 요금제",
    );
    // The point of asking the plan first: a list that would answer 402 is not
    // requested, so the page says which plan carries this rather than showing
    // an error about payment.
    expect(list).not.toHaveBeenCalled();
  });

  it("shows a frame per camera and hands the chosen one over", async () => {
    const used = vi.fn();
    show(<CameraGallery onUse={used} />, onBusiness());

    // Two of the three: the provider select opens on the first authority in
    // sorted order, so Virginia's camera is one filter away rather than mixed
    // into the same grid.
    const cards = await screen.findAllByTestId("camera-card");
    expect(cards).toHaveLength(2);
    expect(screen.queryByText("I-64 AT PARHAM")).not.toBeInTheDocument();

    // Found by what it says rather than by position, so the assertion is
    // about the Delaware camera and not about whatever sorted first.
    const card = cards.find((c) =>
      c.textContent?.includes("I-95 at Christiana"),
    );
    if (!card) throw new Error("Delaware 카드가 없습니다");
    // The picture is the server's last captured frame, fetched by the tag
    // itself — the session is a cookie, so nothing here carries a token.
    const img = within(card).getByRole("img");
    expect(img).toHaveAttribute("src", "/api/cctv/sources/c-de/thumb");
    expect(img).toHaveAttribute("loading", "lazy");

    await userEvent.click(within(card).getByTestId("use-camera"));
    // The id travels with the address, and that is not a detail. A Korean
    // address stops working after about a day; the id is what lets the server
    // move the broadcast onto the camera's new one instead of reconnecting
    // onto the dead address for ever. Dropped here, the whole mechanism is
    // inert and nothing else fails.
    expect(used).toHaveBeenCalledWith({
      url: "https://93.184.216.34/de/1.m3u8",
      sourceId: "c-de",
    });
  });

  it("narrows by authority and by name", async () => {
    show(<CameraGallery />, onBusiness());
    await screen.findAllByTestId("camera-card");

    await userEvent.selectOptions(
      screen.getByLabelText("제공처"),
      "VDOT (Virginia)",
    );
    expect(await screen.findByText("I-64 AT PARHAM")).toBeInTheDocument();
    expect(screen.queryByText("I-95 at Christiana")).not.toBeInTheDocument();
    expect(screen.getByTestId("gallery-count")).toHaveTextContent("1대 중 1대");

    await userEvent.type(screen.getByLabelText("카메라 찾기"), "없는도로");
    expect(screen.getByTestId("gallery-count")).toHaveTextContent(
      "검색어에 맞는 카메라가 없습니다.",
    );
  });

  it("says so rather than showing a broken image when there is no frame", async () => {
    show(<CameraGallery />, onBusiness());
    const cards = await screen.findAllByTestId("camera-card");
    const card = cards.find((c) =>
      c.textContent?.includes("I-95 at Christiana"),
    );
    if (!card) throw new Error("Delaware 카드가 없습니다");
    // jsdom does not load images, so the failure is fired the way a 404 would.
    within(card).getByRole("img").dispatchEvent(new Event("error"));
    expect(await screen.findByText("미리보기 없음")).toBeInTheDocument();
  });

  it("opens the form on a camera handed to it, and shows that camera's frame", async () => {
    const t = onBusiness({ listMedia: vi.fn().mockResolvedValue([]) });
    show(
      <BroadcastForm
        initialCctvUrl="https://93.184.216.34/va/1.m3u8"
        onDone={() => undefined}
        onCancel={() => undefined}
      />,
      t,
    );

    // Opened on the CCTV source, with the address already in the field.
    expect(await screen.findByLabelText("영상 소스")).toHaveValue(
      "traffic_cctv",
    );
    expect(screen.getByLabelText("CCTV 주소")).toHaveValue(
      "https://93.184.216.34/va/1.m3u8",
    );
    expect(await screen.findByTestId("cctv-thumb")).toHaveAttribute(
      "src",
      "/api/cctv/sources/c-va/thumb",
    );
    // Picking is still not proving: the frame is from the last check, so the
    // connection test is what lets it save.
    expect(
      screen.getByText("저장하기 전에 연결 테스트를 실행해 주세요."),
    ).toBeInTheDocument();
  });
});

describe("finding an account and changing the password", () => {
  it("finds the masked address from a name and a phone number", async () => {
    const findId = vi
      .fn()
      .mockResolvedValue({ emails: ["lou******@gmail.com"] });
    show(<SignIn onSignedIn={() => undefined} />, fake({ findId }));
    await userEvent.click(screen.getByRole("button", { name: "아이디 찾기" }));
    await userEvent.type(screen.getByLabelText("이름"), "홍길동");
    await userEvent.type(screen.getByLabelText("휴대폰 번호"), "010-1234-5678");
    await userEvent.click(screen.getByRole("button", { name: "아이디 찾기" }));
    await waitFor(() =>
      expect(findId).toHaveBeenCalledWith("홍길동", "010-1234-5678"),
    );
    expect(await screen.findByText("lou******@gmail.com")).toBeInTheDocument();
  });

  it("asks for a reset link and says the same thing whoever asked", async () => {
    const requestPasswordReset = vi.fn().mockResolvedValue(undefined);
    show(
      <SignIn onSignedIn={() => undefined} />,
      fake({ requestPasswordReset }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: "비밀번호 찾기" }),
    );
    await userEvent.type(screen.getByLabelText("이메일"), "a@example.com");
    await userEvent.click(
      screen.getByRole("button", { name: "재설정 링크 받기" }),
    );
    expect(requestPasswordReset).toHaveBeenCalledWith("a@example.com");
    expect(await screen.findByRole("status")).toHaveTextContent(
      "가입된 계정이 있다면",
    );
  });

  it("asks an old account for its name and phone before anything else", async () => {
    const saved = {
      id: "u1",
      email: "old@example.com",
      plan_id: "pro",
      name: "옛회원",
      phone: "01022223333",
      needs_contact: false,
    };
    const setContact = vi.fn().mockResolvedValue(saved);
    const onSaved = vi.fn();
    show(
      <ContactGate
        me={{ id: "u1", email: "old@example.com", plan_id: "pro", name: null }}
        onSaved={onSaved}
        onLogout={() => undefined}
      />,
      fake({ setContact }),
    );
    await userEvent.type(screen.getByLabelText("휴대폰 번호"), "123");
    await userEvent.type(screen.getByLabelText("이름"), "옛회원");
    await userEvent.click(
      screen.getByRole("button", { name: "저장하고 계속하기" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "휴대폰 번호를 확인해주세요",
    );
    expect(setContact).not.toHaveBeenCalled();
    await userEvent.clear(screen.getByLabelText("휴대폰 번호"));
    await userEvent.type(screen.getByLabelText("휴대폰 번호"), "010-2222-3333");
    await userEvent.click(
      screen.getByRole("button", { name: "저장하고 계속하기" }),
    );
    await waitFor(() =>
      expect(setContact).toHaveBeenCalledWith("010-2222-3333", "옛회원"),
    );
    expect(onSaved).toHaveBeenCalledWith(saved);
  });

  it("changes the password only when the two new ones match", async () => {
    const changePassword = vi.fn().mockResolvedValue(undefined);
    show(
      <AccountPanel
        me={{
          id: "u1",
          email: "me@example.com",
          plan_id: "pro",
          name: "나",
          phone: "01012345678",
        }}
        onChanged={() => undefined}
      />,
      fake({ changePassword }),
    );
    expect(screen.getByText("010-1234-5678")).toBeInTheDocument();
    await userEvent.type(
      screen.getByLabelText("현재 비밀번호"),
      "old-password-1",
    );
    await userEvent.type(
      screen.getByLabelText("새 비밀번호"),
      "new-password-12",
    );
    await userEvent.type(
      screen.getByLabelText("새 비밀번호 확인"),
      "new-password-13",
    );
    await userEvent.click(
      screen.getByRole("button", { name: "비밀번호 변경" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "일치하지 않습니다",
    );
    expect(changePassword).not.toHaveBeenCalled();

    for (const label of ["현재 비밀번호", "새 비밀번호", "새 비밀번호 확인"]) {
      await userEvent.clear(screen.getByLabelText(label));
    }
    await userEvent.type(
      screen.getByLabelText("현재 비밀번호"),
      "old-password-1",
    );
    await userEvent.type(
      screen.getByLabelText("새 비밀번호"),
      "new-password-12",
    );
    await userEvent.type(
      screen.getByLabelText("새 비밀번호 확인"),
      "new-password-12",
    );
    await userEvent.click(
      screen.getByRole("button", { name: "비밀번호 변경" }),
    );
    await waitFor(() =>
      expect(changePassword).toHaveBeenCalledWith(
        "old-password-1",
        "new-password-12",
      ),
    );
  });

  it("sets a new password from the emailed link and drops the token from the URL", async () => {
    // An earlier test swaps `window.location` for a plain object, so the
    // address is given to this one the same way.
    const replaceState = vi
      .spyOn(window.history, "replaceState")
      .mockImplementation(() => undefined);
    Object.defineProperty(window, "location", {
      value: { ...window.location, search: "?token=abc123" },
      configurable: true,
    });
    const confirmPasswordReset = vi.fn().mockResolvedValue(undefined);
    show(<ResetPasswordPage />, fake({ confirmPasswordReset }));
    expect(replaceState).toHaveBeenCalledWith({}, "", "/reset-password");
    replaceState.mockRestore();
    await userEvent.type(
      screen.getByLabelText("새 비밀번호"),
      "brand-new-pass",
    );
    await userEvent.type(
      screen.getByLabelText("새 비밀번호 확인"),
      "brand-new-pass",
    );
    await userEvent.click(
      screen.getByRole("button", { name: "비밀번호 바꾸기" }),
    );
    await waitFor(() =>
      expect(confirmPasswordReset).toHaveBeenCalledWith(
        "abc123",
        "brand-new-pass",
      ),
    );
    expect(await screen.findByRole("status")).toHaveTextContent("바꿨습니다");
  });
});
