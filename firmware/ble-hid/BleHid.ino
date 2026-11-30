// ESP32 -> BLE HID *relative mouse* for iOS AssistiveTouch, on NimBLE-Arduino 2.x.
//
// Ported from iphone-research/control/red/ble/firmware/BleHid/BleHid.ino (tiktok-farm Track 2, step 2.1).
// Mouse only: no keyboard (iOS would register a GCKeyboard and hide the software keyboard) and no touch
// digitizer (unused, and a smaller report map is less fragile across bond/re-pair).
// Flip USE_KEYBOARD to get a BLE keyboard back for experiments.
//
// Board: ESP32 Dev Module (FQBN esp32:esp32:esp32), core esp32 3.3.x, library NimBLE-Arduino 2.5.x.
// Host streams compact commands over USB serial @ 460800 (921600 is unreliable with the macOS CP210x driver).
//
// Serial protocol (one ASCII line per command, '\n' terminated):
//   m <dx> <dy>            relative mouse move, each in [-127,127]      (USE_MOUSE)
//   b <mask>               set mouse button mask (1 = left)             (USE_MOUSE)
//   w <wheel>              scroll wheel [-127,127]                      (USE_MOUSE)
//   t <ms>                 sleep (for batched timing), 0..5000
//   k <keycode> <mods>     press+release HID usage <keycode>            (USE_KEYBOARD)
//   K <keycode> <mods>     press only (hold)       |  U   release all   (USE_KEYBOARD)
//   P <dbm>                set BLE TX power (-12..9, 3 dB steps) for advertising and the live connection
//                          -> "#txpwr <dbm now on the connection>"
//   F                      delete all bonds, advertise again -> "#forgot"
//   p                      ping -> "#pong <connected> <encrypted> <kbSub> <mouseSub> <dgtSub> <connIntervalMs>
//                                         <notifyRetries> <drops> <bonds> <advertising>"
//                          dgtSub is always 0 (no digitizer); kept so the field positions stay unchanged.
// Replies always start with '#', and lines starting with '#' are ignored (safe if TX echoes into RX).
// Every executed line answers "#ok|<line>" ("#ok nc|<line>" while no central is connected), echoing the
// line exactly as received so the host can verify no UART byte was lost; unknown commands answer "#err".
// Batch: several commands on one line separated by ';' -> a single "#ok|<line>".
// Other unsolicited lines: "#ready adv=<0|1>" at boot, "#disc <reason>", "#adv <0|1>".
//
// After changing this firmware: on the iPhone, Settings > Bluetooth > (i) > Forget This Device, then
// re-pair (iOS caches the GATT table of a bonded device).

#include <NimBLEDevice.h>
#include <NimBLEHIDDevice.h>

#define USE_KEYBOARD 0
#define USE_MOUSE 1

#define MOUSE_ID 1
#define KB_ID 2

// BLE TX power in dBm (ESP32 supports -12..+9 in 3 dB steps). The ESP32 sits right next to the phone,
// so the default (+3 dBm) is far more than needed; -9 dBm keeps a solid link at ~1 m while cutting
// RF congestion when several ESP32/phone pairs share a desk later.
static int8_t txPowerDbm = -9;

// Apply txPowerDbm to the default/advertising power and to every connection handle (NimBLE's setPower does not
// touch a connection that is already up).
void applyTxPower() {
  NimBLEDevice::setPower(txPowerDbm);
  esp_power_level_t lvl = (esp_power_level_t)constrain((txPowerDbm + 12) / 3, 0, 7);
  for (int h = ESP_BLE_PWR_TYPE_CONN_HDL0; h <= ESP_BLE_PWR_TYPE_CONN_HDL8; h++) esp_ble_tx_power_set((esp_ble_power_type_t)h, lvl);
}

int connTxPowerDbm() { return esp_ble_tx_power_get(ESP_BLE_PWR_TYPE_CONN_HDL0) * 3 - 12; }

static const uint8_t REPORT_MAP[] = {
#if USE_MOUSE
  // Mouse: 3 buttons, x, y, wheel (relative, signed 8-bit)
  0x05, 0x01, 0x09, 0x02, 0xA1, 0x01, 0x85, MOUSE_ID, 0x09, 0x01, 0xA1, 0x00,
  0x05, 0x09, 0x19, 0x01, 0x29, 0x03, 0x15, 0x00, 0x25, 0x01, 0x95, 0x03, 0x75, 0x01, 0x81, 0x02,
  0x95, 0x01, 0x75, 0x05, 0x81, 0x03,
  0x05, 0x01, 0x09, 0x30, 0x09, 0x31, 0x09, 0x38, 0x15, 0x81, 0x25, 0x7F, 0x75, 0x08, 0x95, 0x03, 0x81, 0x06,
  0xC0, 0xC0,
#endif
#if USE_KEYBOARD
  // Keyboard
  0x05, 0x01, 0x09, 0x06, 0xA1, 0x01, 0x85, KB_ID,
  0x05, 0x07, 0x19, 0xE0, 0x29, 0xE7, 0x15, 0x00, 0x25, 0x01, 0x75, 0x01, 0x95, 0x08, 0x81, 0x02,
  0x95, 0x01, 0x75, 0x08, 0x81, 0x01,
  0x95, 0x06, 0x75, 0x08, 0x15, 0x00, 0x25, 0x65, 0x05, 0x07, 0x19, 0x00, 0x29, 0x65, 0x81, 0x00,
  0xC0,
#endif
};

NimBLEHIDDevice* hid;
#if USE_KEYBOARD
NimBLECharacteristic* kbIn;
#endif
#if USE_MOUSE
NimBLECharacteristic* mouseIn;
#endif
volatile bool connected = false;
volatile bool encrypted = false;
volatile bool kbSub = false;
volatile bool mouseSub = false;
uint8_t buttons = 0;
volatile uint16_t connIntervalUnits = 0;  // x1.25 ms
uint32_t retries = 0, drops = 0;

class ServerCb : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer* s, NimBLEConnInfo& info) override {
    connected = true;
    connIntervalUnits = info.getConnInterval();
    applyTxPower();
    // fast connection interval for low latency (units of 1.25 ms): 7.5–15 ms
    s->updateConnParams(info.getConnHandle(), 6, 12, 0, 200);
  }
  void onConnParamsUpdate(NimBLEConnInfo& info) override { connIntervalUnits = info.getConnInterval(); }
  void onDisconnect(NimBLEServer*, NimBLEConnInfo&, int reason) override {
    Serial.printf("#disc %d\n", reason);
    connected = encrypted = kbSub = mouseSub = false;
    NimBLEDevice::startAdvertising();
  }
  void onAuthenticationComplete(NimBLEConnInfo& info) override { encrypted = info.isEncrypted(); }
};

class ReportCb : public NimBLECharacteristicCallbacks {
  void onSubscribe(NimBLECharacteristic* c, NimBLEConnInfo&, uint16_t sub) override {
#if USE_KEYBOARD
    if (c == kbIn) kbSub = sub != 0;
#endif
#if USE_MOUSE
    if (c == mouseIn) mouseSub = sub != 0;
#endif
  }
};

// notify() fails (no buffers) when reports are queued faster than the link drains them.
// Never drop a report if we can avoid it: retry until accepted.
void push(NimBLECharacteristic* c, const uint8_t* r, size_t n) {
  if (!c) return;
  for (int i = 0; i < 400; i++) {          // up to ~400 ms
    if (c->notify(r, n)) return;
    retries++;
    delay(1);
  }
  drops++;
}

#if USE_MOUSE
void sendMouse(int8_t dx, int8_t dy, int8_t wheel) {
  uint8_t r[4] = {buttons, (uint8_t)dx, (uint8_t)dy, (uint8_t)wheel};
  push(mouseIn, r, sizeof(r));
}
#endif

#if USE_KEYBOARD
void sendKey(uint8_t code, uint8_t mods) {
  uint8_t r[8] = {mods, 0, code, 0, 0, 0, 0, 0};
  push(kbIn, r, sizeof(r));
}
void releaseKeys() {
  uint8_t r[8] = {0};
  push(kbIn, r, sizeof(r));
}
#endif

void setup() {
  Serial.setRxBufferSize(1024);
  Serial.begin(460800);
  NimBLEDevice::init("RB HID");
  applyTxPower();
  bool pwrOk = true;
  NimBLEDevice::setSecurityAuth(true, false, true);  // bonding, no MITM, secure connections
  NimBLEDevice::setSecurityIOCap(BLE_HS_IO_NO_INPUT_OUTPUT);

  NimBLEServer* server = NimBLEDevice::createServer();
  server->setCallbacks(new ServerCb());

  hid = new NimBLEHIDDevice(server);
  hid->setManufacturer("Espressif");
  hid->setPnp(0x02, 0x05AC, 0x820A, 0x0210);
  hid->setHidInfo(0x00, 0x01);
  hid->setReportMap((uint8_t*)REPORT_MAP, sizeof(REPORT_MAP));
  static ReportCb rcb;
#if USE_KEYBOARD
  kbIn = hid->getInputReport(KB_ID);
  kbIn->setCallbacks(&rcb);
#endif
#if USE_MOUSE
  mouseIn = hid->getInputReport(MOUSE_ID);
  mouseIn->setCallbacks(&rcb);
#endif
  hid->setBatteryLevel(100);
  server->start();

  NimBLEAdvertising* adv = NimBLEDevice::getAdvertising();
  adv->setAppearance(0x03C2);  // HID mouse
  adv->addServiceUUID(hid->getHidService()->getUUID());
  adv->setName("RB HID");
  bool advOk = adv->start();
  Serial.printf("#ready adv=%d txpwr=%d(%d)\n", advOk, NimBLEDevice::getPower(), pwrOk);
}

static char line[512];
static size_t len = 0;

bool runOne(char* c) {
  while (*c == ' ') c++;
  int a = 0, b = 0;
  switch (c[0]) {
#if USE_MOUSE
    case 'm': if (sscanf(c + 1, "%d %d", &a, &b) == 2) { sendMouse(constrain(a, -127, 127), constrain(b, -127, 127), 0); return true; } break;
    case 'b': if (sscanf(c + 1, "%d", &a) == 1) { buttons = a & 0x07; sendMouse(0, 0, 0); return true; } break;
    case 'w': if (sscanf(c + 1, "%d", &a) == 1) { sendMouse(0, 0, constrain(a, -127, 127)); return true; } break;
#endif
#if USE_KEYBOARD
    case 'k': if (sscanf(c + 1, "%d %d", &a, &b) == 2) { sendKey(a, b); releaseKeys(); return true; } break;
    case 'K': if (sscanf(c + 1, "%d %d", &a, &b) == 2) { sendKey(a, b); return true; } break;
    case 'U': releaseKeys(); return true;
#endif
    case 't': if (sscanf(c + 1, "%d", &a) == 1) { delay(constrain(a, 0, 5000)); return true; } break;
    case 'P': if (sscanf(c + 1, "%d", &a) == 1) { txPowerDbm = constrain(a, -12, 9); applyTxPower();
                Serial.printf("#txpwr %d\n", connTxPowerDbm()); return false; } break;
    case 'F': NimBLEDevice::deleteAllBonds(); Serial.println("#forgot"); NimBLEDevice::startAdvertising(); return false;
    case 'p': Serial.printf("#pong %d %d %d %d %d %u %lu %lu %d %d\n", connected, encrypted, kbSub, mouseSub,
                            0 /* dgtSub: no digitizer */,
                            (unsigned)(connIntervalUnits * 125 / 100), (unsigned long)retries, (unsigned long)drops,
                            NimBLEDevice::getNumBonds(), NimBLEDevice::getAdvertising()->isAdvertising());
              return false;
    case 0: case '#': return false;
  }
  Serial.println("#err");
  return false;
}

void loop() {
  // Self-heal: if nobody is connected and advertising stopped, advertise again (checked every 2 s).
  static uint32_t lastAdvCheck = 0;
  if (!connected && millis() - lastAdvCheck > 2000) {
    lastAdvCheck = millis();
    if (!NimBLEDevice::getAdvertising()->isAdvertising()) {
      bool ok = NimBLEDevice::startAdvertising();
      Serial.printf("#adv %d\n", ok);
    }
  }
  while (Serial.available()) {
    char ch = Serial.read();
    if (ch == '\n' || ch == '\r') {
      if (len == 0) continue;
      line[len] = 0; len = 0;
      static char echo[512];
      strcpy(echo, line);  // echoed back so the host can verify the command arrived intact
      bool any = false;
      char* save = nullptr;
      for (char* tok = strtok_r(line, ";", &save); tok; tok = strtok_r(nullptr, ";", &save)) any |= runOne(tok);
      if (any) Serial.printf("%s|%s\n", connected ? "#ok" : "#ok nc", echo);
    } else if (len < sizeof(line) - 1) {
      line[len++] = ch;
    }
  }
}
