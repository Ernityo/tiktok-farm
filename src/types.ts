export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export interface DeviceIdentity {
    udid: string;
    name: string;
    osVersion?: string;
    productType?: string;
}

export interface RegisteredDevice extends DeviceIdentity {
    wdaLocalPort?: number;
    mjpegLocalPort?: number;
    /** Port WDA listens on inside the phone (USE_PORT); defaults to WDA_REMOTE_PORT or 8100. */
    wdaRemotePort?: number;
    /** MJPEG port inside the phone (MJPEG_SERVER_PORT); defaults to MJPEG_REMOTE_PORT or 9100. */
    mjpegRemotePort?: number;
    /** Compiled tap-layout key; canonical here, not in pluginData. */
    coordinateProfile?: string;
    /** Where screen images come from: 'wda' (MJPEG frame + lossless PNG) or 'dvt' (DVT PNG only). Default 'wda' on a WDA phone, 'dvt' on the others. */
    eyes?: 'wda' | 'dvt';
    /** Old name of `eyes` ('auto' = 'wda'); still read. */
    captureSource?: 'auto' | 'dvt';
    passcode?: string;
    coordinates?: Record<string, { x: number; y: number }>;
    disabled?: boolean;
    /** What drives the phone: 'wda' (default), 'coredevice' (USB HID, iOS 27+) or 'ble' (ESP32 BLE HID mouse + AssistiveTouch); the last two have no WDA. */
    hands?: 'wda' | 'coredevice' | 'ble';
    /** Old name of `hands`; still read. When both are set they must be the same. */
    controlBackend?: 'wda' | 'coredevice' | 'ble';
    /** BLE phones: the ESP32 serial port on the Mac. */
    bleSerialPort?: string;
    /** BLE phones: pointer calibration (npm run ble:calibrate). */
    bleCalibration?: { offsetPt: number; maxStep: number; homeX: number; homeY: number; minStep?: number; gainPerUnit?: number; gainModel?: 'vector' | 'axis'; planGain?: number; restBonusPt?: number };
    /** BLE phones: AssistiveTouch pointer look (radius, optional coloured border). */
    blePointer?: { radiusPt: number; border?: { color: [number, number, number]; widthPt?: number; tolerance?: number } };
    pluginData: Record<string, JsonObject>;
}

export type ScheduleTiming =
    | { kind: 'now' }
    | { kind: 'once'; runAt: string }
    | { kind: 'daily'; localTime: string; timezone: string }
    | { kind: 'weekly'; localTime: string; timezone: string; weekdays: number[] };

export interface TaskEnvelope<TPayload extends JsonObject = JsonObject> {
    pluginId: string;
    taskType: string;
    taskVersion: number;
    payload: TPayload;
}

export interface CreateTaskInput<TPayload extends JsonObject = JsonObject> {
    deviceUdid: string;
    task: TaskEnvelope<TPayload>;
    timing: ScheduleTiming;
    runWindowMinutes?: number;
}

export interface StoredAsset {
    id: string;
    path: string;
    name: string;
    mimeType: string;
    size: number;
    sha256: string;
}

export interface TaskExecutionResult {
    exitCode: number | null;
    stopped: boolean;
    error?: string;
}

export interface TaskRetryPolicy {
    retryLimit: number;
    retryDelaySeconds: number;
    retryBackoff: boolean;
}
