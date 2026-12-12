/*
 * ARAN - IoT-Based Landslide Monitoring and Wireless Alert System
 * Target Board: ESP32 DevKit v1 (30-pin)
 *
 * Sensors & Peripherals:
 *   - I2C (SDA=21, SCL=22): SSD1306 128x64 OLED (0x3C), MPU6050 IMU (0x68, raw I2C)
 *   - ADC1 Inputs: Soil Moisture (GPIO 34), Rain (GPIO 35), Turbidity (GPIO 32)
 *   - Outputs: Active Buzzer (GPIO 25), Green LED (GPIO 26), Yellow LED (GPIO 27), Red LED (GPIO 14)
 *   - Input: Mute Toggle Push-Button (GPIO 13, INPUT_PULLUP)
 *
 * Serial Commands (115200 baud):
 *   - cal       : Print raw ADC readings (soil, rain, turbidity) every 500 ms for 30 s
 *   - rebase    : Re-capture current MPU6050 orientation as the 0-degree tilt baseline
 *   - wifireset : Erase saved Wi-Fi credentials from NVS and re-open setup portal
 *   - portal    : Open the ARAN-Setup captive Wi-Fi portal manually
 *   - ap        : Switch to the offline ARAN AP dashboard
 */

#include <Arduino.h>
#include <Wire.h>
#include <WiFi.h>
#include <WiFiMulti.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <Preferences.h>
#include <HTTPClient.h>
#include <Ticker.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <math.h>
#include "secrets.h"

// Backward compatibility if an older secrets.h only defines WIFI_SSID / WIFI_PASSWORD
#ifndef WIFI1_SSID
  #ifdef WIFI_SSID
    #define WIFI1_SSID WIFI_SSID
  #else
    #define WIFI1_SSID ""
  #endif
#endif
#ifndef WIFI1_PASSWORD
  #ifdef WIFI_PASSWORD
    #define WIFI1_PASSWORD WIFI_PASSWORD
  #else
    #define WIFI1_PASSWORD ""
  #endif
#endif
#ifndef WIFI2_SSID
  #define WIFI2_SSID ""
#endif
#ifndef WIFI2_PASSWORD
  #define WIFI2_PASSWORD ""
#endif
#ifndef WIFI3_SSID
  #define WIFI3_SSID ""
#endif
#ifndef WIFI3_PASSWORD
  #define WIFI3_PASSWORD ""
#endif
#ifndef WIFI4_SSID
  #define WIFI4_SSID ""
#endif
#ifndef WIFI4_PASSWORD
  #define WIFI4_PASSWORD ""
#endif

// -----------------------------------------------------------------------------
// Pin Definitions (ESP32 DevKit 30-pin)
// -----------------------------------------------------------------------------
constexpr int PIN_SDA        = 21;
constexpr int PIN_SCL        = 22;
constexpr int PIN_SOIL       = 34; // ADC1_CH6 (input-only)
constexpr int PIN_RAIN       = 35; // ADC1_CH7 (input-only)
constexpr int PIN_TURB       = 32; // ADC1_CH4
constexpr int PIN_BUZZER     = 25;
constexpr int PIN_LED_GREEN  = 26;
constexpr int PIN_LED_YELLOW = 27;
constexpr int PIN_LED_RED    = 14;
constexpr int PIN_BUTTON     = 13; // Active-LOW mute button (internal pull-up)

// -----------------------------------------------------------------------------
// Calibration Constants (Run Serial command "cal" to tune for your sensors)
// -----------------------------------------------------------------------------
constexpr int SOIL_DRY   = 3200; // Raw ADC in dry air
constexpr int SOIL_WET   = 1400; // Raw ADC in saturated soil / water
constexpr int RAIN_DRY   = 4095; // Raw ADC when rain plate is dry
constexpr int RAIN_WET   = 1200; // Raw ADC during heavy rain
constexpr int TURB_CLEAR = 3200; // Raw ADC in clear water
constexpr int TURB_MUDDY = 1200; // Raw ADC in muddy runoff

// -----------------------------------------------------------------------------
// Risk Rule Thresholds
// -----------------------------------------------------------------------------
constexpr float THRESH_SOIL = 70.0f; // %
constexpr float THRESH_RAIN = 50.0f; // %
constexpr float THRESH_TILT = 5.0f;  // degrees change from baseline
constexpr float THRESH_TURB = 60.0f; // %

// -----------------------------------------------------------------------------
// Network & Timing Constants
// -----------------------------------------------------------------------------
constexpr uint8_t  OLED_ADDR         = 0x3C;
constexpr uint8_t  MPU_ADDR          = 0x68;
constexpr uint32_t WIFI_BOOT_WAIT_MS      = 15000;
constexpr uint32_t WIFI_RETRY_MS          = 15000;
constexpr uint32_t POST_INTERVAL_MS       = 2000;
constexpr uint32_t HTTP_TIMEOUT_MS        = 2000;
constexpr uint32_t SAMPLE_MS              = 250;
constexpr uint32_t OLED_REFRESH_MS        = 300;
constexpr uint32_t MPU_RETRY_MS           = 5000;
constexpr uint8_t  MPU_FAIL_THRESHOLD     = 4;
constexpr uint32_t CAL_DURATION_MS        = 30000;
constexpr uint32_t CAL_PRINT_MS           = 500;
constexpr uint32_t BOOT_RESET_HOLD_MS     = 5000;
constexpr uint32_t PORTAL_IDLE_TIMEOUT_MS = 300000; // 5 min idle -> ARAN AP fallback

constexpr const char* AP_SSID       = "ARAN";
constexpr const char* SETUP_AP_SSID = "ARAN-Setup";
constexpr const char* AP_PASS       = "aran1234";
constexpr const char* NVS_NAMESPACE = "aran-cfg";

enum RiskLevel : uint8_t {
  RISK_SAFE = 0,
  RISK_WARNING = 1,
  RISK_DANGER = 2
};

// -----------------------------------------------------------------------------
// Global State
// -----------------------------------------------------------------------------
Adafruit_SSD1306 display(128, 64, &Wire, -1);
WebServer apServer(80);
DNSServer dnsServer;
Preferences preferences;
WiFiMulti wifiMulti;
Ticker    ioTicker;
uint8_t   registeredApCount = 0;

bool oledReady     = false;
bool mpuReady      = false;
bool baselineCaptured = false;
uint8_t mpuFailCount  = 0;
bool apMode        = false;
bool portalMode    = false;
bool serverOnline  = false;
int  lastHttpCode  = 0;

String   savedSsid;
String   savedPass;
String   activeServerUrl = String(SERVER_URL);
String   activeDeviceId  = String(DEVICE_ID);
String   portalStatusMsg;
String   scannedNetworkOptions;
uint32_t portalLastActivityMs = 0;

// Shared state touched by 50 ms Ticker and loop()
volatile RiskLevel currentRisk = RISK_SAFE;
volatile bool      buzzerMuted = false;
volatile bool      btnEventPending = false;
volatile bool      btnEventMutedState = false;

void startSetupPortal();
void startApFallback();
void configureWifiMulti();
bool tryConnectWifi(uint32_t maxWaitMs);

// MPU6050 baseline unit vector
float baseAx = 0.0f, baseAy = 0.0f, baseAz = 1.0f;

// Latest sensor values
int   rawSoil = 0, rawRain = 0, rawTurb = 0;
float soilPct = 0.0f, rainPct = 0.0f, tiltDeg = 0.0f, turbPct = 0.0f;
uint8_t   activeRules = 0;

// Mute button debounce state (serviced in Ticker / boot)
bool     lastBtnReading  = HIGH;
bool     stableBtnState  = HIGH;
uint32_t lastDebounceMs  = 0;

// Non-blocking timers
uint32_t lastSampleMs    = 0;
uint32_t lastOledMs      = 0;
uint32_t lastPostMs      = 0;
uint32_t lastWifiRetryMs = 0;
uint32_t lastMpuRetryMs  = 0;
uint32_t lastBuzzerMs    = 0;
bool     buzzerPhase     = false;

// Serial calibration mode state
bool     calActive       = false;
uint32_t calEndMs        = 0;
uint32_t lastCalPrintMs  = 0;
String   serialLine;

// -----------------------------------------------------------------------------
// Helper Functions
// -----------------------------------------------------------------------------
float mapClampedPercent(int raw, int dryOrClearVal, int wetOrMuddyVal) {
  if (dryOrClearVal == wetOrMuddyVal) return 0.0f;
  float pct = (static_cast<float>(raw - dryOrClearVal) * 100.0f) /
              static_cast<float>(wetOrMuddyVal - dryOrClearVal);
  if (pct < 0.0f) pct = 0.0f;
  if (pct > 100.0f) pct = 100.0f;
  return pct;
}

int readAveragedAdc(int pin, uint8_t samples = 8) {
  uint32_t total = 0;
  for (uint8_t i = 0; i < samples; ++i) {
    total += analogRead(pin);
  }
  return static_cast<int>(total / samples);
}

bool initMpu6050() {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(0x6B); // PWR_MGMT_1
  Wire.write(0x00); // Wake up MPU6050
  if (Wire.endTransmission(true) != 0) {
    return false;
  }
  delay(50);
  return true;
}

bool readMpuAccel(float& ax, float& ay, float& az) {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(0x3B); // ACCEL_XOUT_H
  if (Wire.endTransmission(false) != 0) {
    return false;
  }
  uint8_t count = Wire.requestFrom(MPU_ADDR, static_cast<uint8_t>(6));
  if (count < 6) {
    return false;
  }
  int16_t rawX = (static_cast<int16_t>(Wire.read()) << 8) | Wire.read();
  int16_t rawY = (static_cast<int16_t>(Wire.read()) << 8) | Wire.read();
  int16_t rawZ = (static_cast<int16_t>(Wire.read()) << 8) | Wire.read();

  ax = static_cast<float>(rawX) / 16384.0f;
  ay = static_cast<float>(rawY) / 16384.0f;
  az = static_cast<float>(rawZ) / 16384.0f;
  return true;
}

void storeTiltBaseline() {
  float sumX = 0.0f, sumY = 0.0f, sumZ = 0.0f;
  uint8_t valid = 0;
  for (uint8_t i = 0; i < 16; ++i) {
    float ax, ay, az;
    if (readMpuAccel(ax, ay, az)) {
      sumX += ax;
      sumY += ay;
      sumZ += az;
      valid++;
    }
    delay(10);
  }
  if (valid > 0) {
    float mag = sqrtf(sumX * sumX + sumY * sumY + sumZ * sumZ);
    if (mag > 0.001f) {
      baseAx = sumX / mag;
      baseAy = sumY / mag;
      baseAz = sumZ / mag;
      mpuReady = true;
      baselineCaptured = true;
      mpuFailCount = 0;
      Serial.println(F("[MPU6050] Tilt baseline stored."));
      return;
    }
  }
  Serial.println(F("[MPU6050] Failed to read baseline; retaining previous baseline."));
}

float computeTiltChangeDeg() {
  float ax, ay, az;
  if (!readMpuAccel(ax, ay, az)) {
    if (mpuFailCount < MPU_FAIL_THRESHOLD) {
      mpuFailCount++;
    }
    if (mpuFailCount >= MPU_FAIL_THRESHOLD) {
      mpuFailCount = 0;
      Serial.println(F("[MPU6050] Consecutive read failures; attempting I2C recovery..."));
      if (initMpu6050()) {
        mpuReady = true;
        Serial.println(F("[MPU6050] Re-initialized after I2C error."));
        if (!baselineCaptured) {
          storeTiltBaseline();
        }
      } else {
        mpuReady = false;
        lastMpuRetryMs = millis();
      }
    }
    return tiltDeg; // Retain last reading if I2C read transiently fails
  }

  mpuFailCount = 0;
  float mag = sqrtf(ax * ax + ay * ay + az * az);
  if (mag < 0.001f) return tiltDeg;

  float dot = (ax / mag) * baseAx + (ay / mag) * baseAy + (az / mag) * baseAz;
  if (dot > 1.0f) dot = 1.0f;
  if (dot < -1.0f) dot = -1.0f;

  float deg = acosf(dot) * (180.0f / PI);
  if (deg < 0.0f) deg = 0.0f;
  if (deg > 90.0f) deg = 90.0f;
  return deg;
}

const char* riskLabelText(RiskLevel level) {
  switch (level) {
    case RISK_DANGER:  return "DANGER";
    case RISK_WARNING: return "WARNING";
    default:           return "SAFE";
  }
}

void sampleSensorsAndEvaluate() {
  rawSoil = readAveragedAdc(PIN_SOIL);
  rawRain = readAveragedAdc(PIN_RAIN);
  rawTurb = readAveragedAdc(PIN_TURB);

  soilPct = mapClampedPercent(rawSoil, SOIL_DRY, SOIL_WET);
  rainPct = mapClampedPercent(rawRain, RAIN_DRY, RAIN_WET);
  turbPct = mapClampedPercent(rawTurb, TURB_CLEAR, TURB_MUDDY);

  if (!mpuReady) {
    uint32_t now = millis();
    if ((now - lastMpuRetryMs) >= MPU_RETRY_MS) {
      lastMpuRetryMs = now;
      if (initMpu6050()) {
        mpuReady = true;
        if (!baselineCaptured) {
          storeTiltBaseline();
        } else {
          Serial.println(F("[MPU6050] Recovered."));
        }
      }
    }
  }
  tiltDeg = mpuReady ? computeTiltChangeDeg() : 0.0f;

  uint8_t hits = 0;
  if (soilPct >= THRESH_SOIL) hits++;
  if (rainPct >= THRESH_RAIN) hits++;
  if (tiltDeg >= THRESH_TILT) hits++;
  if (turbPct >= THRESH_TURB) hits++;
  activeRules = hits;

  if (hits >= 3) {
    currentRisk = RISK_DANGER;
  } else if (hits == 2) {
    currentRisk = RISK_WARNING;
  } else {
    currentRisk = RISK_SAFE;
  }
}

void handleMuteButton() {
  bool reading = digitalRead(PIN_BUTTON);
  uint32_t now = millis();
  if (reading != lastBtnReading) {
    lastDebounceMs = now;
    lastBtnReading = reading;
  }
  if ((now - lastDebounceMs) > 50 && reading != stableBtnState) {
    stableBtnState = reading;
    if (stableBtnState == LOW) {
      bool nextMuted = !buzzerMuted;
      buzzerMuted = nextMuted;
      btnEventMutedState = nextMuted;
      btnEventPending = true;
      if (nextMuted) {
        digitalWrite(PIN_BUZZER, LOW);
      }
    }
  }
}

void updateLedsAndBuzzer() {
  uint32_t now = millis();
  RiskLevel risk = currentRisk;
  bool muted = buzzerMuted;

  digitalWrite(PIN_LED_GREEN,  risk == RISK_SAFE    ? HIGH : LOW);
  digitalWrite(PIN_LED_YELLOW, risk == RISK_WARNING ? HIGH : LOW);

  if (risk == RISK_DANGER) {
    bool blink = ((now / 250) % 2) == 0;
    digitalWrite(PIN_LED_RED, blink ? HIGH : LOW);
  } else {
    digitalWrite(PIN_LED_RED, LOW);
  }

  if (muted || risk == RISK_SAFE) {
    digitalWrite(PIN_BUZZER, LOW);
    return;
  }

  if (risk == RISK_WARNING) {
    if (now - lastBuzzerMs >= (buzzerPhase ? 150UL : 3850UL)) {
      lastBuzzerMs = now;
      buzzerPhase = !buzzerPhase;
      digitalWrite(PIN_BUZZER, buzzerPhase ? HIGH : LOW);
    }
  } else if (risk == RISK_DANGER) {
    if (now - lastBuzzerMs >= 250UL) {
      lastBuzzerMs = now;
      buzzerPhase = !buzzerPhase;
      digitalWrite(PIN_BUZZER, buzzerPhase ? HIGH : LOW);
    }
  }
}

void serviceHardwareIo() {
  handleMuteButton();
  updateLedsAndBuzzer();
}

void showOledBanner(const char* title, const char* subtitle) {
  if (!oledReady) return;
  display.clearDisplay();
  display.setTextWrap(false);
  display.setTextColor(SSD1306_WHITE);
  display.setTextSize(2);
  display.setCursor(0, 12);
  display.println(title);
  display.setTextSize(1);
  display.setCursor(0, 38);
  display.println(subtitle);
  display.display();
}

void updateOled() {
  if (!oledReady) return;
  display.clearDisplay();
  display.setTextSize(1);
  display.setTextWrap(false);
  display.setTextColor(SSD1306_WHITE);

  char line[24];
  display.setCursor(0, 0);
  snprintf(
      line,
      sizeof(line),
      "ARAN %-7s %u/4%s",
      riskLabelText(currentRisk),
      activeRules,
      buzzerMuted ? " [M]" : "");
  display.print(line);

  display.setCursor(0, 10);
  display.printf("SOIL:%3.0f%%  RAIN:%3.0f%%", soilPct, rainPct);

  display.setCursor(0, 20);
  display.printf("TILT:%4.1fd TURB:%3.0f%%", tiltDeg, turbPct);

  if (portalMode) {
    display.setCursor(0, 32);
    display.print(F("PORTAL:ARAN-Setup"));
    display.setCursor(0, 43);
    display.print(F("IP:192.168.4.1"));
    display.setCursor(0, 54);
    display.print(F("PASS:aran1234 SRV:--"));
  } else if (apMode) {
    display.setCursor(0, 32);
    display.print(F("SSID:ARAN (AP MODE)"));
    display.setCursor(0, 43);
    display.print(F("IP:192.168.4.1"));
    display.setCursor(0, 54);
    display.print(F("RSSI:--   SRV:FAIL"));
  } else if (WiFi.status() == WL_CONNECTED) {
    String ssid = WiFi.SSID();
    if (ssid.length() > 16) {
      ssid = ssid.substring(0, 15) + "~";
    }
    display.setCursor(0, 32);
    display.print(F("SSID:"));
    display.print(ssid);

    display.setCursor(0, 43);
    display.print(F("IP:"));
    display.print(WiFi.localIP().toString());

    int rssiVal = static_cast<int>(WiFi.RSSI());
    display.setCursor(0, 54);
    snprintf(line, sizeof(line), "RSSI:%ddBm SRV:%s", rssiVal, serverOnline ? "OK" : "FAIL");
    display.print(line);
  } else {
    display.setCursor(0, 32);
    display.print(F("SSID:Connecting..."));
    display.setCursor(0, 43);
    display.print(F("IP:0.0.0.0"));
    display.setCursor(0, 54);
    display.print(F("RSSI:--   SRV:FAIL"));
  }
  display.display();
}

String normalizeServerUrl(String url) {
  url.trim();
  while (url.length() > 1 && url.endsWith("/")) {
    url.remove(url.length() - 1);
  }
  return url;
}

String normalizeDeviceId(String devId) {
  devId.trim();
  if (devId.length() > 100) {
    devId = devId.substring(0, 100);
  }
  return devId;
}

void loadSavedConfig() {
  savedSsid = "";
  savedPass = "";
  String savedUrl = "";
  String savedDev = "";

  if (preferences.begin(NVS_NAMESPACE, true)) {
    savedSsid = preferences.getString("wifi_ssid", "");
    savedPass = preferences.getString("wifi_pass", "");
    savedUrl  = preferences.getString("server_url", "");
    savedDev  = preferences.getString("device_id", "");
    preferences.end();
  }

  savedUrl = normalizeServerUrl(savedUrl);
  if (savedUrl.length() > 0) {
    activeServerUrl = savedUrl;
  } else {
    activeServerUrl = normalizeServerUrl(String(SERVER_URL));
  }

  savedDev = normalizeDeviceId(savedDev);
  if (savedDev.length() > 0) {
    activeDeviceId = savedDev;
  } else {
    String fallbackDev = normalizeDeviceId(String(DEVICE_ID));
    activeDeviceId = fallbackDev.length() > 0 ? fallbackDev : String("ESP32-NODE-01");
  }
}

void saveConfigToNvs(
    const String& ssid,
    const String& pass,
    const String& serverUrl,
    const String& deviceId) {
  preferences.begin(NVS_NAMESPACE, false);
  if (ssid.length() > 0) {
    preferences.putString("wifi_ssid", ssid);
    preferences.putString("wifi_pass", pass);
    savedSsid = ssid;
    savedPass = pass;
  }
  String cleanUrl = normalizeServerUrl(serverUrl);
  if (cleanUrl.length() > 0) {
    preferences.putString("server_url", cleanUrl);
    activeServerUrl = cleanUrl;
  } else {
    preferences.remove("server_url");
    activeServerUrl = normalizeServerUrl(String(SERVER_URL));
  }
  String cleanDev = normalizeDeviceId(deviceId);
  if (cleanDev.length() > 0) {
    preferences.putString("device_id", cleanDev);
    activeDeviceId = cleanDev;
  } else {
    preferences.remove("device_id");
    String fallbackDev = normalizeDeviceId(String(DEVICE_ID));
    activeDeviceId = fallbackDev.length() > 0 ? fallbackDev : String("ESP32-NODE-01");
  }
  preferences.end();
  Serial.println(F("[NVS] Configuration saved."));
}

void clearSavedWifiCredentials() {
  preferences.begin(NVS_NAMESPACE, false);
  preferences.remove("wifi_ssid");
  preferences.remove("wifi_pass");
  preferences.end();
  savedSsid = "";
  savedPass = "";
  Serial.println(F("[NVS] Saved Wi-Fi credentials erased."));
}

void addKnownNetworkIfNonEmpty(const char* ssid, const char* password) {
  if (ssid != nullptr && strlen(ssid) > 0) {
    wifiMulti.addAP(ssid, (password != nullptr) ? password : "");
    registeredApCount++;
  }
}

void configureWifiMulti() {
  wifiMulti.APlistClean();
  registeredApCount = 0;
  if (savedSsid.length() > 0) {
    addKnownNetworkIfNonEmpty(savedSsid.c_str(), savedPass.c_str());
  }
  addKnownNetworkIfNonEmpty(WIFI1_SSID, WIFI1_PASSWORD);
  addKnownNetworkIfNonEmpty(WIFI2_SSID, WIFI2_PASSWORD);
  addKnownNetworkIfNonEmpty(WIFI3_SSID, WIFI3_PASSWORD);
  addKnownNetworkIfNonEmpty(WIFI4_SSID, WIFI4_PASSWORD);
  Serial.printf("[WiFi] Configured %u known network(s) in WiFiMulti.\n", registeredApCount);
}

bool tryConnectWifi(uint32_t maxWaitMs) {
  if (registeredApCount == 0) {
    Serial.println(F("[WiFi] No networks configured."));
    return false;
  }
  WiFi.mode(WIFI_STA);
  Serial.print(F("[WiFi] Connecting via WiFiMulti"));
  uint32_t startMs = millis();
  while ((millis() - startMs) < maxWaitMs) {
    if ((millis() - lastSampleMs) >= SAMPLE_MS) {
      lastSampleMs = millis();
      sampleSensorsAndEvaluate();
    }
    if ((millis() - lastOledMs) >= OLED_REFRESH_MS) {
      lastOledMs = millis();
      updateOled();
    }
    if (wifiMulti.run(1200) == WL_CONNECTED) {
      Serial.println();
      Serial.print(F("[WiFi] Connected to "));
      Serial.print(WiFi.SSID());
      Serial.print(F(" IP="));
      Serial.print(WiFi.localIP());
      Serial.print(F(" RSSI="));
      Serial.println(WiFi.RSSI());
      return true;
    }
    Serial.print('.');
  }
  Serial.println();
  return WiFi.status() == WL_CONNECTED;
}

String jsonEscape(const String& raw) {
  String out;
  out.reserve(raw.length() + 8);
  for (size_t i = 0; i < raw.length(); ++i) {
    char c = raw[i];
    if (c == '\\') out += F("\\\\");
    else if (c == '"') out += F("\\\"");
    else if (c == '\n') out += F("\\n");
    else if (c == '\r') out += F("\\r");
    else if (c == '\t') out += F("\\t");
    else if (static_cast<uint8_t>(c) < 0x20) {
      char buf[8];
      snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned int>(static_cast<uint8_t>(c)));
      out += buf;
    } else {
      out += c;
    }
  }
  return out;
}

void postReadingToServer() {
  if (apMode || portalMode || WiFi.status() != WL_CONNECTED) {
    serverOnline = false;
    return;
  }

  int rssiVal = static_cast<int>(WiFi.RSSI());
  if (rssiVal < -120) rssiVal = -120;
  if (rssiVal > 0)    rssiVal = 0;

  uint32_t freeHeap = ESP.getFreeHeap();
  uint32_t uptimeS  = millis() / 1000UL;

  char metricsPart[192];
  snprintf(
      metricsPart,
      sizeof(metricsPart),
      "\"soil\":%.2f,\"rain\":%.2f,\"tilt\":%.2f,"
      "\"turb\":%.2f,\"rssi\":%d,\"free_heap\":%lu,\"uptime_s\":%lu}",
      soilPct,
      rainPct,
      tiltDeg,
      turbPct,
      rssiVal,
      static_cast<unsigned long>(freeHeap),
      static_cast<unsigned long>(uptimeS));

  String payload;
  payload.reserve(320);
  payload += F("{\"device_id\":\"");
  payload += jsonEscape(activeDeviceId);
  payload += F("\",");
  payload += metricsPart;

  HTTPClient http;
  String endpoint;
  endpoint.reserve(activeServerUrl.length() + 16);
  endpoint = activeServerUrl;
  endpoint += F("/api/readings");
  uint32_t timeoutMs = activeServerUrl.startsWith("https://") ? 4000 : HTTP_TIMEOUT_MS;
  http.setConnectTimeout(timeoutMs);
  http.setTimeout(timeoutMs);

  if (!http.begin(endpoint)) {
    serverOnline = false;
    return;
  }
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-API-Key", API_KEY);

  lastHttpCode = http.POST(payload);
  http.end();

  serverOnline = (lastHttpCode >= 200 && lastHttpCode < 300);
  if (!serverOnline) {
    Serial.printf("[HTTP] POST failed (code=%d)\n", lastHttpCode);
  }
}

String htmlEscape(const String& raw) {
  String out;
  out.reserve(raw.length() + 8);
  for (size_t i = 0; i < raw.length(); ++i) {
    char c = raw[i];
    if (c == '&') out += F("&amp;");
    else if (c == '<') out += F("&lt;");
    else if (c == '>') out += F("&gt;");
    else if (c == '"') out += F("&quot;");
    else if (c == '\'') out += F("&#39;");
    else out += c;
  }
  return out;
}

void refreshWifiScan() {
  int count = WiFi.scanNetworks(false, false);
  scannedNetworkOptions = "";
  scannedNetworkOptions.reserve(1024);
  if (count > 0) {
    for (int i = 0; i < count; ++i) {
      String ssid = WiFi.SSID(i);
      if (ssid.length() == 0) continue;
      String escaped = htmlEscape(ssid);
      String selectedAttr = (savedSsid.length() > 0 && ssid == savedSsid) ? F(" selected") : F("");
      scannedNetworkOptions += "<option value='" + escaped + "'" + selectedAttr + ">";
      scannedNetworkOptions += escaped + " (" + String(WiFi.RSSI(i)) + " dBm";
      if (WiFi.encryptionType(i) != WIFI_AUTH_OPEN) {
        scannedNetworkOptions += ", locked";
      }
      scannedNetworkOptions += ")</option>";
    }
  }
  WiFi.scanDelete();
}

void stopPortalOrAp() {
  dnsServer.stop();
  apServer.stop();
  WiFi.softAPdisconnect(true);
  portalMode = false;
  apMode = false;
}

void handleApRoot() {
  if (portalMode) {
    portalLastActivityMs = millis();
  }
  String html;
  html.reserve(2048);
  html += F(
      "<!doctype html><html><head><meta charset='utf-8'>"
      "<meta http-equiv='refresh' content='2'>"
      "<meta name='viewport' content='width=device-width,initial-scale=1'>"
      "<title>ARAN AP Fallback</title>"
      "<style>body{font-family:monospace;background:#191c1e;color:#f3ecde;padding:20px;}"
      ".card{max-width:420px;margin:auto;padding:16px;border-radius:10px;background:#262b2f;border:1px solid #4e565e;}"
      ".risk{font-size:22px;font-weight:bold;margin:8px 0;}"
      ".row{display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid #383e44;}"
      ".btn{margin-top:12px;width:100%;padding:10px;background:#3a6b8c;color:#fff;border:0;border-radius:6px;font-family:monospace;cursor:pointer;}"
      "</style></head><body><div class='card'>"
      "<h2>ARAN ESP32 (AP MODE)</h2>");
  html += "<div class='row'><span>Device ID</span><strong>" + htmlEscape(activeDeviceId) + "</strong></div>";
  html += "<div class='risk'>STATUS: " + String(riskLabelText(currentRisk)) + " (" + String(activeRules) + "/4)</div>";
  html += "<div class='row'><span>Soil Moisture</span><strong>" + String(soilPct, 1) + " %</strong></div>";
  html += "<div class='row'><span>Rain Intensity</span><strong>" + String(rainPct, 1) + " %</strong></div>";
  html += "<div class='row'><span>Slope Tilt</span><strong>" + String(tiltDeg, 1) + " deg</strong></div>";
  html += "<div class='row'><span>Turbidity</span><strong>" + String(turbPct, 1) + " %</strong></div>";
  html += "<div class='row'><span>Buzzer</span><strong>" + String(buzzerMuted ? "MUTED" : "ACTIVE") + "</strong></div>";
  html += "<div class='row'><span>Uptime</span><strong>" + String(millis() / 1000UL) + " s</strong></div>";
  html += "<form method='POST' action='/setup'><button class='btn' type='submit'>Open Wi-Fi Setup Portal</button></form>";
  html += F("</div></body></html>");
  apServer.send(200, "text/html", html);
}

void handlePortalRoot() {
  portalLastActivityMs = millis();
  String html;
  html.reserve(3072);
  html += F(
      "<!doctype html><html><head><meta charset='utf-8'>"
      "<meta name='viewport' content='width=device-width,initial-scale=1'>"
      "<title>ARAN Wi-Fi Setup</title>"
      "<style>body{font-family:sans-serif;background:#16191c;color:#f3ecde;margin:0;padding:18px;}"
      ".card{max-width:440px;margin:auto;background:#23282d;border:1px solid #444d56;border-radius:10px;padding:18px;}"
      "h2{margin:0 0 6px;}label{display:block;font-size:13px;margin:12px 0 4px;color:#c9d1d9;}"
      "input,select{width:100%;box-sizing:border-box;padding:9px;border-radius:6px;border:1px solid #444d56;background:#14171a;color:#f3ecde;}"
      ".btn{margin-top:14px;width:100%;padding:10px;border:0;border-radius:6px;background:#2f855a;color:#fff;font-weight:bold;cursor:pointer;}"
      ".btn-sec{background:#3a444d;margin-top:8px;font-weight:normal;}"
      ".msg{padding:8px 10px;border-radius:6px;background:#3a2b1c;border:1px solid #8a5a2b;margin-bottom:10px;font-size:13px;}"
      ".note{font-size:12px;color:#9da7b1;margin-top:8px;}"
      "a{color:#7cc4ff;}"
      "</style></head><body><div class='card'>"
      "<h2>ARAN Wi-Fi Setup</h2>"
      "<p class='note'>Select a 2.4 GHz network or type an SSID, then save to NVS.</p>");
  if (portalStatusMsg.length() > 0) {
    html += "<div class='msg'>" + htmlEscape(portalStatusMsg) + "</div>";
  }
  html += F("<form method='POST' action='/save'>");
  html += F("<label for='ssid_select'>Nearby Wi-Fi Networks (<a href='/scan'>Rescan</a>)</label>");
  html += F("<select id='ssid_select' name='ssid_select'><option value=''>-- Choose scanned network --</option>");
  html += scannedNetworkOptions;
  html += F("</select>");
  html += F("<label for='ssid_manual'>Or Enter SSID Manually (optional)</label>");
  html += "<input id='ssid_manual' name='ssid_manual' type='text' value='" + htmlEscape(savedSsid) + "' placeholder='Leave blank to use dropdown'>";
  html += F("<label for='password'>Wi-Fi Password</label>");
  html += F("<input id='password' name='password' type='password' placeholder='Leave blank for open network'>");
  html += F("<label for='server_url'>Backend Server URL (HTTP or HTTPS)</label>");
  html += "<input id='server_url' name='server_url' type='text' value='" + htmlEscape(activeServerUrl) + "' placeholder='http://192.168.1.100:8000'>";
  html += F("<label for='device_id'>Device ID</label>");
  html += "<input id='device_id' name='device_id' type='text' maxlength='100' value='" + htmlEscape(activeDeviceId) + "' placeholder='ESP32-NODE-01'>";
  html += F("<button class='btn' type='submit'>Save &amp; Connect</button></form>");
  html += F("<form method='POST' action='/offline'><button class='btn btn-sec' type='submit'>Use Offline Sensor Dashboard (AP: ARAN)</button></form>");
  html += F("<p class='note'><a href='/dashboard'>View live sensor readings now</a></p>");
  html += F("</div></body></html>");
  apServer.send(200, "text/html", html);
}

void handlePortalRedirect() {
  portalLastActivityMs = millis();
  apServer.sendHeader("Location", "http://192.168.4.1/", true);
  apServer.send(302, "text/plain", "Redirecting to ARAN Wi-Fi Setup");
}

void handlePortalScan() {
  portalLastActivityMs = millis();
  refreshWifiScan();
  portalStatusMsg = "Wi-Fi scan refreshed.";
  apServer.sendHeader("Location", "/", true);
  apServer.send(302, "text/plain", "");
}

void handlePortalSave() {
  portalLastActivityMs = millis();
  String manualSsid = apServer.arg("ssid_manual");
  manualSsid.trim();
  String selectedSsid = apServer.arg("ssid_select");
  selectedSsid.trim();
  String chosenSsid = manualSsid.length() > 0 ? manualSsid : selectedSsid;
  String newPass = apServer.arg("password");
  String newUrl = apServer.arg("server_url");
  String newDev = apServer.arg("device_id");

  if (chosenSsid.length() == 0 && savedSsid.length() == 0 && registeredApCount == 0) {
    portalStatusMsg = "Select or enter a Wi-Fi SSID before saving.";
    handlePortalRoot();
    return;
  }

  saveConfigToNvs(chosenSsid, newPass, newUrl, newDev);

  String html;
  html.reserve(1024);
  html += F(
      "<!doctype html><html><head><meta charset='utf-8'>"
      "<meta name='viewport' content='width=device-width,initial-scale=1'>"
      "<title>Connecting...</title>"
      "<style>body{font-family:sans-serif;background:#16191c;color:#f3ecde;padding:24px;}"
      ".card{max-width:420px;margin:auto;background:#23282d;padding:18px;border-radius:10px;border:1px solid #444d56;}"
      "</style></head><body><div class='card'><h3>Settings Saved</h3><p>Connecting to ");
  html += htmlEscape(chosenSsid.length() > 0 ? chosenSsid : String("known Wi-Fi"));
  html += F("...</p><p>Device: ");
  html += htmlEscape(activeDeviceId);
  html += F("</p><p>Server: ");
  html += htmlEscape(activeServerUrl);
  html += F("</p><p>Check the OLED display for connection status.</p></div></body></html>");
  apServer.send(200, "text/html", html);

  uint32_t waitStart = millis();
  while ((millis() - waitStart) < 400) {
    apServer.handleClient();
    delay(10);
  }

  stopPortalOrAp();
  configureWifiMulti();
  if (!tryConnectWifi(WIFI_BOOT_WAIT_MS)) {
    portalStatusMsg = "Could not connect. Check password and 2.4 GHz Wi-Fi.";
    startSetupPortal();
  } else {
    portalStatusMsg = "";
  }
}

void startSetupPortal() {
  stopPortalOrAp();
  WiFi.mode(WIFI_AP_STA);
  refreshWifiScan();
  WiFi.softAP(SETUP_AP_SSID, AP_PASS);
  dnsServer.start(53, "*", WiFi.softAPIP());

  apServer.on("/", HTTP_GET, handlePortalRoot);
  apServer.on("/scan", HTTP_GET, handlePortalScan);
  apServer.on("/save", HTTP_POST, handlePortalSave);
  apServer.on("/offline", HTTP_POST, []() { startApFallback(); });
  apServer.on("/dashboard", HTTP_GET, handleApRoot);
  apServer.on("/generate_204", HTTP_GET, handlePortalRedirect);
  apServer.on("/hotspot-detect.html", HTTP_GET, handlePortalRedirect);
  apServer.on("/fwlink", HTTP_GET, handlePortalRedirect);
  apServer.on("/connecttest.txt", HTTP_GET, handlePortalRedirect);
  apServer.on("/ncsi.txt", HTTP_GET, handlePortalRedirect);
  apServer.onNotFound(handlePortalRedirect);
  apServer.begin();

  portalMode = true;
  apMode = false;
  portalLastActivityMs = millis();
  Serial.print(F("[Portal] Captive portal active. SSID=ARAN-Setup IP="));
  Serial.println(WiFi.softAPIP());
}

void startApFallback() {
  stopPortalOrAp();
  apMode = true;
  portalMode = false;
  WiFi.mode(WIFI_AP);
  WiFi.softAP(AP_SSID, AP_PASS);
  apServer.on("/", HTTP_GET, handleApRoot);
  apServer.on("/setup", HTTP_POST, []() {
    portalStatusMsg = "";
    startSetupPortal();
  });
  apServer.onNotFound(handleApRoot);
  apServer.begin();
  Serial.print(F("[WiFi] Fallback AP active. SSID=ARAN IP="));
  Serial.println(WiFi.softAPIP());
}

void handleSerialCommands() {
  while (Serial.available() > 0) {
    char ch = static_cast<char>(Serial.read());
    if (ch == '\r') continue;
    if (ch == '\n') {
      serialLine.trim();
      serialLine.toLowerCase();
      if (serialLine == "cal") {
        calActive = true;
        calEndMs = millis() + CAL_DURATION_MS;
        lastCalPrintMs = 0;
        Serial.println(F("[CAL] Printing raw ADC for 30 s..."));
      } else if (serialLine == "rebase") {
        storeTiltBaseline();
      } else if (serialLine == "wifireset") {
        clearSavedWifiCredentials();
        showOledBanner("WIFI RESET", "Saved Wi-Fi cleared");
        delay(1500);
        stopPortalOrAp();
        WiFi.disconnect(false);
        configureWifiMulti();
        if (!tryConnectWifi(WIFI_BOOT_WAIT_MS)) {
          portalStatusMsg = "Wi-Fi credentials reset.";
          startSetupPortal();
        }
      } else if (serialLine == "portal") {
        portalStatusMsg = "";
        startSetupPortal();
      } else if (serialLine == "ap") {
        startApFallback();
      } else if (serialLine.length() > 0) {
        Serial.println(F("[CMD] Unknown. Use: cal, rebase, wifireset, portal, ap"));
      }
      serialLine = "";
    } else if (serialLine.length() < 64) {
      serialLine += ch;
    }
  }

  if (calActive) {
    uint32_t now = millis();
    if (static_cast<int32_t>(now - calEndMs) >= 0) {
      calActive = false;
      Serial.println(F("[CAL] Finished 30 s calibration stream."));
    } else if (now - lastCalPrintMs >= CAL_PRINT_MS) {
      lastCalPrintMs = now;
      Serial.printf("RAW ADC -> Soil: %d | Rain: %d | Turb: %d\n", rawSoil, rawRain, rawTurb);
    }
  }
}

void checkBootWifiResetButton() {
  if (digitalRead(PIN_BUTTON) != LOW) {
    return;
  }
  uint32_t holdStart = millis();
  uint32_t lastDraw = 0;
  while (digitalRead(PIN_BUTTON) == LOW) {
    uint32_t elapsed = millis() - holdStart;
    if (elapsed >= BOOT_RESET_HOLD_MS) {
      clearSavedWifiCredentials();
      showOledBanner("WIFI RESET", "Saved Wi-Fi cleared");
      delay(1500);
      while (digitalRead(PIN_BUTTON) == LOW) {
        delay(10);
      }
      lastBtnReading = HIGH;
      stableBtnState = HIGH;
      return;
    }
    if (oledReady && (millis() - lastDraw >= 200)) {
      lastDraw = millis();
      uint32_t remSec = (BOOT_RESET_HOLD_MS - elapsed + 999) / 1000;
      char sub[24];
      snprintf(sub, sizeof(sub), "Hold %lu s to reset", static_cast<unsigned long>(remSec));
      showOledBanner("BTN HELD", sub);
    }
    delay(25);
  }
}

// -----------------------------------------------------------------------------
// Arduino Setup & Main Loop
// -----------------------------------------------------------------------------
void setup() {
  Serial.begin(115200);
  analogReadResolution(12);
  analogSetAttenuation(ADC_11db);
  serialLine.reserve(64);

  pinMode(PIN_SOIL, INPUT);
  pinMode(PIN_RAIN, INPUT);
  pinMode(PIN_TURB, INPUT);
  pinMode(PIN_BUZZER, OUTPUT);
  pinMode(PIN_LED_GREEN, OUTPUT);
  pinMode(PIN_LED_YELLOW, OUTPUT);
  pinMode(PIN_LED_RED, OUTPUT);
  pinMode(PIN_BUTTON, INPUT_PULLUP);

  digitalWrite(PIN_BUZZER, LOW);
  digitalWrite(PIN_LED_GREEN, LOW);
  digitalWrite(PIN_LED_YELLOW, LOW);
  digitalWrite(PIN_LED_RED, LOW);

  Wire.begin(PIN_SDA, PIN_SCL);
  oledReady = display.begin(SSD1306_SWITCHCAPVCC, OLED_ADDR);

  loadSavedConfig();
  checkBootWifiResetButton();
  ioTicker.attach_ms(50, serviceHardwareIo);

  if (oledReady) {
    showOledBanner("ARAN EDGE", "Connecting Wi-Fi...");
  }

  mpuReady = initMpu6050();
  if (mpuReady) {
    storeTiltBaseline();
  } else {
    lastMpuRetryMs = millis();
    Serial.println(F("[MPU6050] Not detected at 0x68."));
  }

  configureWifiMulti();
  if (!tryConnectWifi(WIFI_BOOT_WAIT_MS)) {
    Serial.println(F("[WiFi] Timeout after 15 s; starting ARAN-Setup portal."));
    startSetupPortal();
  }
}

void loop() {
  uint32_t now = millis();

  if (btnEventPending) {
    btnEventPending = false;
    Serial.print(F("[BTN] Buzzer "));
    Serial.println(btnEventMutedState ? F("MUTED") : F("UNMUTED"));
  }
  handleSerialCommands();

  if (now - lastSampleMs >= SAMPLE_MS) {
    lastSampleMs = now;
    sampleSensorsAndEvaluate();
  }

  if (now - lastOledMs >= OLED_REFRESH_MS) {
    lastOledMs = now;
    updateOled();
  }

  if (portalMode) {
    dnsServer.processNextRequest();
    apServer.handleClient();
    if (now - portalLastActivityMs >= PORTAL_IDLE_TIMEOUT_MS) {
      Serial.println(F("[Portal] Idle timeout; switching to ARAN AP dashboard."));
      startApFallback();
    }
    return;
  }

  if (apMode) {
    apServer.handleClient();
    return;
  }

  if (WiFi.status() != WL_CONNECTED) {
    serverOnline = false;
    if (registeredApCount > 0 && (now - lastWifiRetryMs >= WIFI_RETRY_MS)) {
      lastWifiRetryMs = now;
      wifiMulti.run(1200);
    }
  } else if (now - lastPostMs >= POST_INTERVAL_MS) {
    lastPostMs = now;
    postReadingToServer();
  }
}
