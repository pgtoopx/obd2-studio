import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function loadOBDCore() {
  const code = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "obd-core.js"), "utf8");
  const storageMap = new Map();
  const sandbox = {
    window: null,
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
    },
    console,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Map,
    Set,
    RegExp,
    Error,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox, { filename: "obd-core.js" });
  return sandbox.OBDCore;
}

const OBDCore = loadOBDCore();

test("parseElmFrames reassembles interleaved 11-bit ISO-TP, 29-bit CAN, and ATH0 indexed lines", () => {
  const interleaved = [
    "7E8 10 14 49 02 01 4B 50 41",
    "7E9 03 7F 22 31",
    "7E8 21 32 30 32 32 4D 55 53",
    "7E8 22 53 4F 44 32 32 30 31",
  ].join("\n");

  const parsed = OBDCore.parseElmFrames(interleaved);
  const f7e8 = parsed.frames.find((f) => f.rx_id === "7E8");
  const f7e9 = parsed.frames.find((f) => f.rx_id === "7E9");
  assert.ok(f7e8);
  assert.ok(f7e9);
  assert.equal(f7e8.payload.slice(0, 3).join(" "), "49 02 01");
  const vinChars = f7e8.payload.slice(3, 20).map((h) => String.fromCharCode(parseInt(h, 16))).join("");
  assert.equal(vinChars, "KPA2022MUSSOD2201");
  assert.equal(f7e9.payload.join(" "), "7F 22 31");

  const p29 = OBDCore.parseElmFrames("18DAF110 04 62 F1 90 41");
  assert.equal(p29.frames[0].rx_id, "18DAF110");
  assert.equal(p29.frames[0].payload.join(" "), "62 F1 90 41");

  const ath0 = OBDCore.parseElmFrames("00E\n0: 41 70 07 0D 80 0C\n1: A0 00 00 00 00 00 00");
  assert.equal(ath0.frames[0].payload.slice(0, 6).join(" "), "41 70 07 0D 80 0C");
});

test("decodeSignal matches all SENSOR_CATALOG decoders and supports bitfields/endianness/enums", () => {
  const catalogJson = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, "docs", "profiles", "catalog.json"), "utf8"),
  );
  const obd2Signals = Object.fromEntries(
    catalogJson.vehicles.generic_obd2.signals.map((s) => [s.signal_key, s]),
  );

  const vectors = {
    "0105": [["00"], ["5A"], ["FF"]],
    "0167": [["03", "58"]],
    "015C": [["7A"]],
    "016B": [["01", "80"], ["03", "00", "96"]],
    "010F": [["43"]],
    "0168": [["01", "45"]],
    "0177": [["01", "4B"]],
    "0175": [["01", "C8"]],
    "0146": [["3D"]],
    "010B": [["64"]],
    "0133": [["64"]],
    "0170_CMD": [["03", "0D", "80"]],
    "0170_ACT": [["03", "0D", "80", "0C", "A0", "00"]],
    "0171": [["01", "1B", "58"], ["00", "1B", "58"]],
    "0171_ACT": [["03", "80", "CC"], ["01", "80", "01"]],
    "016F": [["01", "63", "00"], ["00", "63", "00"]],
    "0169_CMD_A": [["1B", "80", "7F", "80", "40", "3E"]],
    "0169_ACT_A": [["1B", "80", "7F", "80", "40", "3E"]],
    "0169_CMD_B": [["1B", "80", "7F", "80", "40", "3E"]],
    "0169_ACT_B": [["1B", "80", "7F", "80", "40", "3E"], ["03", "80", "7F", "80", "40", "3E"]],
    "0110": [["03", "52"]],
    "012C": [["5A"]],
    "012D": [["85"]],
    "0111": [["20"]],
    "014C": [["80"]],
    "0142": [["37", "78"]],
    "012F": [["A3"]],
    "011F": [["00", "78"]],
    "0121": [["00", "2A"]],
    "0131": [["00", "0C"]],
    "014D": [["00", "2A"]],
    "014E": [["01", "00"]],
    "010C": [["0C", "80"]],
    "010D": [["52"]],
    "0104": [["2C"]],
    "0149": [["30"]],
    "0123": [["0A", "8C"]],
    "015E": [["00", "64"]],
    "0161": [["BD"]],
    "0162": [["9E"]],
    "0163": [["01", "A4"]],
    "016D_CMD": [["03", "32", "50", "32", "00"]],
    "016D_ACT": [["03", "32", "50", "32", "00"], ["01", "32", "50", "32", "00"]],
    "017A": [["07", "00", "91", "2D", "B4", "2D", "23"], ["01", "FF", "CE"]],
    "017A_IN": [["07", "00", "91", "2D", "B4", "2D", "23"]],
    "017A_OUT": [["07", "00", "91", "2D", "B4", "2D", "23"]],
    "017C_IN": [["03", "05", "AA"]],
    "017C_OUT": [["03", "05", "AA", "05", "28"]],
    "018C": [["00", "00", "00", "00", "00", "00", "00", "00", "00", "20", "00"], ["00", "00", "00", "00", "00", "00", "00", "00", "00", "FF", "FF"]],
    "018C_S2": [["00", "00", "00", "00", "00", "00", "00", "00", "00", "20", "00", "28", "00"]],
    "0178": [["07", "0B", "B8", "0F", "A0", "13", "88"], ["00", "07", "08"]],
    "0178_S2": [["07", "0B", "B8", "0F", "A0", "13", "88"]],
    "0178_S3": [["07", "0B", "B8", "0F", "A0", "13", "88"]],
    "018B": [["65", "03", "CC", "01", "90", "02", "58"], ["01", "00"]],
    "018B_TRIG": [["65", "03", "CC", "01", "90", "02", "58"]],
    "018B_AVGT": [["65", "03", "CC", "01", "90", "02", "58"]],
    "018B_AVGD": [["65", "03", "CC", "01", "90", "02", "58"]],
  };

  for (const catItem of OBDCore.SENSOR_CATALOG) {
    const sigDef = obd2Signals[catItem.id];
    assert.ok(sigDef, `Missing ${catItem.id} in catalog.json generic_obd2`);
    if (catItem.id === "ATRV") {
      assert.equal(OBDCore.decodeSignal(sigDef, [], "14.2V"), 14.2);
      continue;
    }
    for (const vec of vectors[catItem.id]) {
      assert.equal(
        OBDCore.decodeSignal(sigDef, vec),
        catItem.decoder(vec),
        `Mismatch for ${catItem.id} with ${vec.join(" ")}`,
      );
    }
  }

  assert.equal(
    OBDCore.decodeSignal({ bix: 0, bit_len: 16, endian: "little", signed: true }, ["EC", "FF"]),
    -20,
  );
  assert.equal(
    OBDCore.decodeSignal({ bix: 4, bit_len: 4, endian: "big", signed: false }, ["A5"]),
    5,
  );
  assert.equal(
    OBDCore.decodeSignal({ bix: 0, bit_len: 8, enum_map: { "1": "ACTIVE" } }, ["01"]),
    "ACTIVE",
  );
});

test("UDS, Readiness, Mode 06, and Mode 09 decoders handle standard responses", () => {
  const dtcRes = OBDCore.decodeUdsDtcs(["59", "02", "FF", "02", "99", "00", "2F"]);
  assert.equal(dtcRes.ok, true);
  assert.equal(dtcRes.dtcs[0].code, "P0299");
  assert.equal(dtcRes.dtcs[0].status_flags.confirmed, true);

  const snap = OBDCore.decodeUdsSnapshot([
    "59", "04", "02", "99", "00", "2F", "01", "02", "F4", "0C", "0C", "80", "F4", "05", "82",
  ]);
  assert.equal(snap.ok, true);
  assert.equal(snap.records[0].items.find((d) => d.did === "F40C").value, 800);
  assert.equal(snap.records[0].items.find((d) => d.did === "F405").value, 90);

  const ext = OBDCore.decodeUdsExtendedData([
    "59", "06", "02", "99", "00", "2F", "01", "03", "02", "05",
  ]);
  assert.equal(ext.ok, true);
  assert.equal(ext.records[0].record_number, "01");
  assert.equal(ext.records[0].bytes[0], 3);
  assert.equal(ext.records[0].data_hex, "03 02 05");

  const spark = OBDCore.decodeImReadiness(["41", "01", "82", "07", "65", "00"]);
  assert.equal(spark.ok, true);
  assert.equal(spark.mil_on, true);
  assert.equal(spark.ignition_type, "spark");

  const diesel = OBDCore.decodeImReadiness(["41", "01", "00", "0F", "E0", "00"]);
  assert.equal(diesel.ok, true);
  assert.equal(diesel.ignition_type, "compression");

  const m06 = OBDCore.decodeMode06Results(["46", "01", "01", "05", "00", "32", "00", "10", "00", "64"]);
  assert.equal(m06.ok, true);
  assert.equal(m06.results[0].passed, true);

  const cvn = OBDCore.decodeMode09Cvn(["49", "06", "01", "12", "34", "AB", "CD"]);
  assert.equal(cvn.ok, true);
  assert.equal(cvn.cvns[0], "1234ABCD");

  const ipt = OBDCore.decodeMode09Ipt(["49", "08", "04", "00", "64", "00", "C8"]);
  assert.equal(ipt.ok, true);
  assert.equal(ipt.counters[0].value, 100);
});

test("resolveDpfConfig, DpfRegenMonitor, and matchVehicleProfile behave universally", () => {
  const cfg = OBDCore.resolveDpfConfig({
    configs: {
      dpf: {
        regen_temp_min_c: 590,
        temp_pid: "2211AA",
        status_pid: "2211BB",
        soot_pid: "018C",
      },
    },
  });
  assert.equal(cfg.temp_regen_active, 590);
  assert.equal(cfg.egt_sensor_ids[0], "2211AA");

  const mon = new OBDCore.DpfRegenMonitor();
  const active = mon.evaluate(
    { configs: { dpf: cfg } },
    { "2211AA": { value: 605 }, "017A": { value: 14 }, "018C": { value: 42 } },
  );
  assert.equal(active.state, "REGENERATING");
  assert.equal(active.isRegenerating, true);

  const profiles = [
    { slug: "generic_obd2", fuel_type: "universal", vin_pattern: null },
    { slug: "generic_gasoline", fuel_type: "gasoline", vin_pattern: null },
    { slug: "generic_diesel", fuel_type: "diesel", vin_pattern: null },
    { slug: "ssangyong_musso_2022_d22dtr", fuel_type: "diesel", vin_pattern: "KPA,KPT" },
  ];

  assert.equal(
    OBDCore.matchVehicleProfile(profiles, { vin: "KPA2022MUSSOD2201", fuelTypeCode: 4 }).slug,
    "ssangyong_musso_2022_d22dtr",
  );
  assert.equal(
    OBDCore.matchVehicleProfile(profiles, { vin: "1HGCM82633A004352", fuelTypeCode: 1 }).slug,
    "generic_gasoline",
  );
  assert.equal(
    OBDCore.matchVehicleProfile(profiles, { vin: null, fuelTypeCode: null, ignitionType: null }).slug,
    "generic_obd2",
  );
});

test("issue #1: 0171, 017A, 018C, 0178, 016B decoders & DPF config", () => {
  const byId = OBDCore.CATALOG_BY_ID;

  // Bug 1: 0171 VGT B*100/255 & C*100/255 with Byte A support bits
  assert.equal(byId["0171"].decoder(["01", "1B", "58"]), Math.round((0x1b * 1000) / 255) / 10);
  assert.equal(byId["0171"].decoder(["00", "1B", "58"]), null);
  assert.ok(byId["0171_ACT"], "Missing 0171_ACT");
  assert.equal(byId["0171_ACT"].decoder(["01", "80", "01"]), null);
  assert.equal(byId["0171_ACT"].decoder(["03", "80", "CC"]), Math.round((0xcc * 1000) / 255) / 10);

  // Bug 2: 017A DPF Delta-P signed kPa + inlet/outlet
  assert.equal(byId["017A"].unit, "kPa");
  assert.equal(byId["017A"].decoder(["07", "00", "91", "2D", "B4", "2D", "23"]), 1.45);
  assert.equal(byId["017A"].decoder(["01", "FF", "CE"]), -0.5);
  assert.equal(byId["017A"].decoder(["00", "00", "91"]), null);
  assert.ok(byId["017A_IN"], "Missing 017A_IN");
  assert.ok(byId["017A_OUT"], "Missing 017A_OUT");
  assert.equal(byId["017A_IN"].decoder(["07", "00", "91", "2D", "B4", "2D", "23"]), 117);
  assert.equal(byId["017A_OUT"].decoder(["07", "00", "91", "2D", "B4", "2D", "23"]), 115.55);

  // Bug 3: 018C Wideband O2 lambda1/lambda2 + FFFF saturated + removed from default soot_sensor_id
  assert.match(byId["018C"].name, /O2/i);
  assert.equal(byId["018C"].unit, "λ");
  assert.equal(byId["018C"].decoder(["00", "00", "00", "00", "00", "00", "00", "00", "00", "20", "00"]), 1);
  assert.equal(byId["018C"].decoder(["00", "00", "00", "00", "00", "00", "00", "00", "00", "FF", "FF"]), null);
  assert.ok(byId["018C_S2"], "Missing 018C_S2");
  assert.equal(byId["018C_S2"].decoder(["00", "00", "00", "00", "00", "00", "00", "00", "00", "20", "00", "28", "00"]), 1.25);
  assert.equal(byId["018C_S2"].decoder(["00", "00", "00", "00", "00", "00", "00", "00", "00", "20", "00", "FF", "FF"]), null);

  const defaultDieselDpf = OBDCore.resolveDpfConfig(OBDCore.VEHICLE_PROFILES.find((p) => p.id === "generic_diesel"));
  assert.equal(defaultDieselDpf.soot_sensor_id, "");

  // Bug 6: 0178 EGT sensors 1, 2, 3
  assert.equal(byId["0178"].decoder(["00", "07", "08"]), null);
  assert.ok(byId["0178_S2"], "Missing 0178_S2");
  assert.ok(byId["0178_S3"], "Missing 0178_S3");
  const vec78 = ["07", "0B", "B8", "0F", "A0", "13", "88"];
  assert.equal(byId["0178"].decoder(vec78), 260);
  assert.equal(byId["0178_S2"].decoder(vec78), 360);
  assert.equal(byId["0178_S3"].decoder(vec78), 460);

  // Bug 7: 016B/0177/0175 Byte A support bit gating
  assert.equal(byId["016B"].decoder(["00", "28"]), null);
  assert.equal(byId["0177"].decoder(["00", "28"]), null);
  assert.equal(byId["0175"].decoder(["00", "28"]), null);
});

test("issue #1: requested SAE PIDs 0161, 0169, 016D, 016F, 018B, 014D, 014E", () => {
  const byId = OBDCore.CATALOG_BY_ID;
  for (const sid of [
    "014D", "014E", "0161", "0169_CMD_A", "0169_ACT_A", "0169_CMD_B", "0169_ACT_B",
    "016D_CMD", "016D_ACT", "016F", "018B", "018B_TRIG", "018B_AVGT", "018B_AVGD",
  ]) {
    assert.ok(byId[sid], `Missing ${sid} in OBDCore.CATALOG_BY_ID`);
  }

  assert.equal(byId["0161"].decoder(["BD"]), 64);
  const vec69 = ["1B", "80", "7F", "80", "40", "3E"];
  assert.equal(byId["0169_CMD_A"].decoder(vec69), 50.2);
  assert.equal(byId["0169_ACT_A"].decoder(vec69), 49.8);
  assert.equal(byId["0169_CMD_B"].decoder(vec69), 25.1);
  assert.equal(byId["0169_ACT_B"].decoder(vec69), 24.3);
  assert.equal(byId["0169_ACT_B"].decoder(["03", "80", "7F", "80", "40", "3E"]), null);

  const vec6d = ["03", "32", "50", "32", "00"];
  assert.equal(byId["016D_CMD"].decoder(vec6d), 1288);
  assert.equal(byId["016D_ACT"].decoder(vec6d), 1280);
  assert.equal(byId["016D_ACT"].decoder(["01", "32", "50", "32", "00"]), null);

  assert.equal(byId["016F"].decoder(["01", "63", "00"]), 99);
  assert.equal(byId["016F"].decoder(["00", "63", "00"]), null);

  const vec8b = ["65", "03", "CC", "01", "90", "02", "58"];
  assert.equal(byId["018B"].decoder(vec8b), "Regen Activa");
  assert.equal(byId["018B"].decoder(["01", "00"]), "Inactivo");
  assert.equal(byId["018B_TRIG"].decoder(vec8b), 80);
  assert.equal(byId["018B_AVGT"].decoder(vec8b), 400);
  assert.equal(byId["018B_AVGD"].decoder(vec8b), 600);
});

test("catalog.json carries universal active vehicle and declarative family configs", () => {
  const catalogJson = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, "docs", "profiles", "catalog.json"), "utf8"),
  );
  assert.equal(catalogJson.active_vehicle_slug, "generic_obd2");
  assert.ok(Array.isArray(catalogJson.vehicles.generic_obd2.configs.default_watch_ids));
  assert.ok(Array.isArray(catalogJson.vehicles.generic_obd2.configs.checklists));
  assert.equal(catalogJson.vehicles.generic_obd2.configs.dpf, undefined);
  assert.equal(catalogJson.vehicles.generic_gasoline.configs.dpf, undefined);
  assert.ok(catalogJson.vehicles.generic_gasoline.configs.default_watch_ids.includes("0106"));
  assert.equal(catalogJson.vehicles.generic_diesel.configs.dpf.temp_regen_active, 550);
  assert.equal(catalogJson.vehicles.ssangyong_musso_2022_d22dtr.configs.dpf.temp_regen_active, 560);
});

test("CapacitorBluetoothTransport lists devices, connects, sends AT commands, and disconnects", async () => {
  const obdCore = loadOBDCore();
  const code = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "transports.js"), "utf8");
  const calls = [];
  const mockElmBluetooth = {
    async listDevices(opts) {
      calls.push(["listDevices", opts]);
      return {
        ok: true,
        devices: [{ address: "AA:BB:CC:11:22:33", name: "vLinker MC+", type: "ble", bonded: true, rssi: -55 }],
      };
    },
    async connect(opts) {
      calls.push(["connect", opts]);
      return { ok: true, mode: "ble", address: opts.address, name: "vLinker MC+" };
    },
    async sendCommand(opts) {
      calls.push(["sendCommand", opts.cmd]);
      if (opts.cmd === "ATI") return { ok: true, raw: "ELM327 v2.3" };
      if (opts.cmd === "ATDP") return { ok: true, raw: "AUTO, ISO 15765-4 (CAN 11/500)" };
      return { ok: true, raw: "OK" };
    },
    async disconnect() {
      calls.push(["disconnect"]);
      return { ok: true };
    },
  };

  const sandbox = {
    window: null,
    OBDCore: obdCore,
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: { ElmBluetooth: mockElmBluetooth },
    },
    performance: { now: () => Date.now() },
    console,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Map,
    Set,
    RegExp,
    Error,
    Promise,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox);

  assert.equal(sandbox.OBDTransports.isCapacitorNative(), true);
  const listed = await sandbox.OBDTransports.CapacitorBluetoothTransport.listDevices({ scanMs: 2500 });
  assert.equal(listed.ok, true);
  assert.equal(listed.devices.length, 1);
  assert.equal(listed.devices[0].address, "AA:BB:CC:11:22:33");

  const bt = new sandbox.OBDTransports.CapacitorBluetoothTransport();
  const conn = await bt.connect({ address: "AA:BB:CC:11:22:33", name: "vLinker MC+" });
  assert.equal(conn.ok, true);
  assert.equal(bt.mode, "ble");
  assert.ok(calls.some(([name, arg]) => name === "connect" && Array.isArray(arg.bleProfiles)));
  assert.ok(calls.some(([name, arg]) => name === "sendCommand" && arg === "ATZ"));

  await bt.disconnect();
  assert.equal(bt.mode, "disconnected");
  assert.ok(calls.some(([name]) => name === "disconnect"));
});

test("lookupWmiOffline resolves exact 3-char and 2-char WMI prefixes offline", () => {
  const obdCore = loadOBDCore();
  const plain = (x) => (x ? JSON.parse(JSON.stringify(x)) : x);
  assert.deepEqual(plain(obdCore.lookupWmiOffline("KPA2022MUSSOD2201")), { wmi: "KPA", make: "SsangYong" });
  assert.deepEqual(plain(obdCore.lookupWmiOffline("1fa6p8cf0h5000001")), { wmi: "1FA", make: "Ford" });
  assert.deepEqual(plain(obdCore.lookupWmiOffline("JTDBR32E830000001")), { wmi: "JTD", make: "Toyota" });
  assert.equal(obdCore.lookupWmiOffline("ZZ"), null);
});

test("issue #1: strict ATRV parsing and readiness support-bit / diesel monitors", async () => {
  const sandbox = loadTransportsSandbox();
  const obdCore = sandbox.OBDCore;
  const { DirectELMEngine } = sandbox.OBDTransports;

  // Bug 4: strict ATRV
  assert.equal(obdCore.decodeSignal({ special_decoder: "atrv" }, [], "14.2V"), 14.2);
  assert.equal(obdCore.decodeSignal({ special_decoder: "atrv" }, [], "ATRV\n12.8V\r>"), 12.8);
  assert.equal(obdCore.decodeSignal({ special_decoder: "atrv" }, [], "41 0C 0F A0"), null);
  assert.equal(obdCore.decodeSignal({ special_decoder: "atrv" }, [], "ELM327 v2.1"), null);

  const engine = new DirectELMEngine();
  engine.mode = "tcp";
  let nextAtrv = "41 0C 0F A0";
  let next0101 = "7E8 06 41 01 81 0E EB 41";
  engine.sendAT = async (cmd) => {
    if (cmd === "ATRV") return nextAtrv;
    if (cmd === "0101") return next0101;
    if (cmd === "03") return "7E8 04 43 01 02 99";
    return "NO DATA";
  };

  await engine.pollIds(["ATRV"]);
  assert.equal(engine.latest["ATRV"], undefined);
  assert.equal(engine.batteryVoltage, null);

  nextAtrv = "13.9V";
  await engine.pollIds(["ATRV"]);
  assert.equal(engine.latest["ATRV"].value, 13.9);
  assert.equal(engine.batteryVoltage, 13.9);

  // Bug 8: readiness support bits & diesel monitors (Musso 81 0E EB 41)
  const dieselDtcs = await engine.readDTCs();
  assert.equal(dieselDtcs.mil_on, true);
  assert.equal(dieselDtcs.dtc_count, 1);
  assert.equal(dieselDtcs.monitors.boost_pressure, "OK");
  assert.equal(dieselDtcs.monitors.nox_scr_monitor, "OK");
  assert.equal(dieselDtcs.monitors.exhaust_gas_sensor, "OK");
  assert.equal(dieselDtcs.monitors.egr_vvt, "OK");
  assert.equal(dieselDtcs.monitors.pm_filter, "Pendiente");
  assert.equal(dieselDtcs.monitors.nmhc_catalyst, "Pendiente");

  // Spark readiness must respect support bits and not emit diesel dpf_pm
  next0101 = "7E8 06 41 01 00 07 61 00";
  const sparkDtcs = await engine.readDTCs();
  assert.equal(sparkDtcs.monitors.catalyst, "OK");
  assert.equal(sparkDtcs.monitors.o2_sensor, "OK");
  assert.equal(sparkDtcs.monitors.dpf_pm, undefined);
});

test("issue #1: pollIds timeout >= 500ms, echo/PID mismatch filtering, and clearing stale latest on null", async () => {
  const sandbox = loadTransportsSandbox();
  const obdCore = sandbox.OBDCore;
  const { DirectELMEngine } = sandbox.OBDTransports;

  // Fallback token scan must not falsely match 41 0C inside a valid 41 05 frame payload
  assert.deepEqual([...obdCore.extractDataBytes("7E8 05 41 05 41 0C 00", "41", "0C")], []);

  const engine = new DirectELMEngine();
  engine.mode = "tcp";
  const seenTimeouts = [];
  let resp010c = "0105\n41 05 41 0C 0F A0";
  let resp016b = "7E8 04 41 6B 01 80";
  engine.sendAT = async (cmd, timeoutMs) => {
    seenTimeouts.push([cmd, timeoutMs]);
    if (cmd === "010C") return resp010c;
    if (cmd === "016B") return resp016b;
    return "NO DATA";
  };

  await engine.pollIds(["010C", "016B"]);
  const rpmTimeout = seenTimeouts.find(([c]) => c === "010C")?.[1];
  assert.ok(rpmTimeout >= 500, `Expected 010C poll timeout >= 500ms, got ${rpmTimeout}`);
  // Mismatched echo/PID response must be discarded
  assert.equal(engine.latest["010C"], undefined);
  // Valid 016B recorded initially
  assert.equal(engine.latest["016B"].value, 88);

  // Subsequent 016B response with Byte A = 00 (unsupported) must clear stale latest["016B"]
  resp016b = "7E8 04 41 6B 00 28";
  resp010c = "010C\n7E8 04 41 0C 0C 80";
  await engine.pollIds(["010C", "016B"]);
  assert.equal(engine.latest["010C"].value, 800);
  assert.equal(engine.latest["016B"], undefined);
});

function loadTransportsSandbox(extraGlobals = {}) {
  const obdCore = loadOBDCore();
  const code = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "transports.js"), "utf8");
  const sandbox = {
    window: null,
    OBDCore: obdCore,
    performance: { now: () => Date.now() },
    console,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Map,
    Set,
    RegExp,
    Error,
    Promise,
    ...extraGlobals,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox);
  return sandbox;
}

test("DemoTransport inherits DirectELMEngine scanner methods and simulates DTCs/DPF", async () => {
  const sandbox = loadTransportsSandbox();
  const demo = new sandbox.OBDTransports.DemoTransport("generic_diesel");
  const conn = await demo.connect({ vehicleSlug: "generic_diesel" });
  assert.equal(conn.ok, true);

  const dtcsBefore = await demo.readDTCs();
  assert.equal(dtcsBefore.ok, true);
  assert.equal(dtcsBefore.confirmed[0].code, "P0299");

  const ecuDisc = await demo.discoverEcus("powertrain_11bit", "ATSP6", 50);
  assert.equal(ecuDisc.ok, true);
  assert.ok(ecuDisc.ecus.length >= 1);

  const ident = await demo.readEcuIdentSheet({ code: "ECM", tx_id: "7E0", rx_id: "7E8" });
  assert.equal(ident.ok, true);
  assert.ok(ident.values?.F190);

  const scan = await demo.execScannerCommand({ code: "ECM", tx_id: "7E0", rx_id: "7E8" }, "0105");
  assert.equal(scan.ok, true);
  assert.equal(scan.results.length, 1);

  const clr = await demo.clearDTCs();
  assert.equal(clr.ok, true);
  const dtcsAfter = await demo.readDTCs();
  assert.equal(dtcsAfter.confirmed.length, 0);
});

test("CapacitorTcpTransport connects, runs AT commands, and disconnects via _CapacitorPluginTransport", async () => {
  const calls = [];
  const sandbox = loadTransportsSandbox({
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: {
        ElmTcp: {
          async connect(opts) {
            calls.push(["connect", opts.host, opts.port]);
            return { ok: true, host: opts.host, port: opts.port };
          },
          async sendCommand(opts) {
            calls.push(["sendCommand", opts.cmd]);
            if (opts.cmd === "ATI") return { ok: true, raw: "ELM327 v2.3" };
            return { ok: true, raw: "OK" };
          },
          async disconnect() {
            calls.push(["disconnect"]);
            return { ok: true };
          },
        },
      },
    },
  });

  const tcp = new sandbox.OBDTransports.CapacitorTcpTransport();
  const res = await tcp.connect({ host: "192.168.0.10", port: 35000 });
  assert.equal(res.ok, true);
  assert.equal(tcp.mode, "wifi");
  assert.ok(calls.some(([fn, cmd]) => fn === "sendCommand" && cmd === "ATZ"));
  await tcp.disconnect();
  assert.equal(tcp.mode, "disconnected");
});

test("ReplayTransport replays local rawBusBuffer frames and terminal mutating command guard catches 04/14/2E", async () => {
  const sandbox = loadTransportsSandbox();
  const replay = new sandbox.OBDTransports.ReplayTransport("http://127.0.0.1:8080");
  const res = await replay.connect({
    useBuffer: true,
    vehicleSlug: "generic_obd2",
    logs: [
      { cmd: "0105", raw_response: "7E8 03 41 05 7B", module_code: "ECM", tx_id: "7DF", rx_id: "7E8" },
      { cmd: "ATRV", raw_response: "12.6V", module_code: "ECM", tx_id: "7DF", rx_id: "--" },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(replay.mode, "replay");
  assert.equal(replay.latest["0105"]?.value, 83);
  assert.equal(replay.batteryVoltage, 12.6);
  assert.equal((await replay.clearDTCs()).ok, false);

  const termCode = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "terminal.js"), "utf8");
  const termSandbox = { console, String, RegExp };
  vm.runInNewContext(termCode, termSandbox);
  assert.equal(termSandbox._isPotentiallyMutatingCommand("04"), true);
  assert.equal(termSandbox._isPotentiallyMutatingCommand("14 FF FF FF"), true);
  assert.equal(termSandbox._isPotentiallyMutatingCommand("2E F1 90 41"), true);
  assert.equal(termSandbox._isPotentiallyMutatingCommand("10 02"), true);
  assert.equal(termSandbox._isPotentiallyMutatingCommand("010C"), false);
  assert.equal(termSandbox._isPotentiallyMutatingCommand("ATRV"), false);
});

function loadAppRuntimeSandbox(overrides = {}) {
  const storageMap = new Map();
  const elements = new Map();
  const makeEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        innerText: "",
        innerHTML: "",
        value: "",
        checked: false,
        disabled: false,
        title: "",
        className: "",
        attributes: {},
        classList: {
          _set: new Set(),
          add(...cls) { cls.forEach((c) => this._set.add(c)); },
          remove(...cls) { cls.forEach((c) => this._set.delete(c)); },
          toggle(c, force) {
            if (force === undefined) {
              if (this._set.has(c)) this._set.delete(c); else this._set.add(c);
            } else if (force) this._set.add(c); else this._set.delete(c);
          },
          contains(c) { return this._set.has(c); },
        },
        setAttribute(k, v) { this.attributes[k] = String(v); },
        getAttribute(k) { return this.attributes[k] ?? null; },
        removeAttribute(k) { delete this.attributes[k]; },
      });
    }
    return elements.get(id);
  };
  [
    "setWakeLockStatus", "setKeepScreenAwake", "btnWakeLock", "wakeLockIcon",
    "connBadge", "connDot", "connText", "adapterSubtitle", "btnDisconnect",
    "btnDisconnectTop", "drawerToggleLabel", "connModalDisconnectSection",
    "batBadge", "pollBadge", "sensorCountBadge", "logDot", "logLabel",
    "btnLog", "recLivePill", "recLiveCount", "vehicleInfoBar", "replayStatusBanner",
  ].forEach(makeEl);

  const docObj = {
    visibilityState: overrides.visibilityState ?? "visible",
    hidden: overrides.hidden ?? false,
    documentElement: { classList: { toggle() {}, add() {}, remove() {} } },
    getElementById: (id) => elements.get(id) || null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };

  const sandbox = {
    window: null,
    document: docObj,
    navigator: overrides.navigator || {},
    Capacitor: overrides.Capacitor,
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
    },
    fetch: async () => ({ ok: false, json: async () => ({}) }),
    OBDCore: loadOBDCore(),
    OBDAppLogger: overrides.OBDAppLogger || null,
    OBDStorage: {
      saveRecording: async () => {},
      listRecordings: async () => [],
    },
    OBDTransports: overrides.OBDTransports || loadTransportsSandbox({ Capacitor: overrides.Capacitor }).OBDTransports,
    showConnAlert: () => {},
    escapeHtml: (s) => String(s),
    getSupportedIds: () => ["0105"],
    getWatchIdsForActiveTab: () => ["0105"],
    refreshVehicleInfo: async () => {},
    autoMatchVehicleByVin: async () => {},
    scanDTCs: async () => {},
    refreshSqliteSessions: async () => {},
    refreshStoredRecordingsList: async () => {},
    updateClientRawCount: () => {},
    drawThermalChart: () => {},
    detectCapabilities: () => {},
    closeConnectModal: () => {},
    resetMinMax: () => {},
    updateMinMaxStats: () => {},
    updatePostAssemblyUI: () => {},
    syncDisplayPreferences: () => {},
    syncAudioButtonUI: () => {},
    applyTheme: () => {},
    prefillConnectionModalDefaults: () => {},
    renderAllSensors: () => {},
    console,
    performance,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Map,
    Set,
    RegExp,
    Error,
    Promise,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);

  for (const file of ["state.js", "connections.js", "sessions.js"]) {
    const code = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", file), "utf8");
    vm.runInContext(code, sandbox, { filename: file });
  }
  const getState = () => vm.runInContext(
    "({ AppSettings, isRecordingCsv, activeRecording, transportType, screenWakeLock })",
    sandbox,
  );
  return { sandbox, elements, docObj, getState };
}

test("syncScreenWakeLock uses native ObdKeepAlive.setKeepScreenOn when visible and falls back to navigator.wakeLock", async () => {
  const nativeCalls = [];
  const { sandbox, elements, docObj, getState } = loadAppRuntimeSandbox({
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: {
        ObdKeepAlive: {
          async setKeepScreenOn(opts) {
            nativeCalls.push(Boolean(opts?.enabled));
            return { ok: true, enabled: Boolean(opts?.enabled) };
          },
        },
      },
    },
  });

  const { AppSettings } = getState();
  AppSettings.load();
  AppSettings.set("keepScreenAwake", true);
  await new Promise((r) => setTimeout(r, 10));

  assert.deepEqual(nativeCalls, [true]);
  assert.equal(elements.get("setWakeLockStatus").innerText, "Activo");
  assert.equal(elements.get("btnWakeLock").getAttribute("aria-pressed"), "true");

  // When hidden, screen wake lock releases cleanly while setting remains enabled
  docObj.visibilityState = "hidden";
  docObj.hidden = true;
  await sandbox.syncScreenWakeLock();
  assert.equal(nativeCalls.at(-1), false);

  // Returning to visible re-acquires even before connecting
  docObj.visibilityState = "visible";
  docObj.hidden = false;
  await sandbox.syncScreenWakeLock();
  assert.equal(nativeCalls.at(-1), true);

  // Web fallback when native plugin is absent
  let released = false;
  let webRequests = 0;
  const webEnv = loadAppRuntimeSandbox({
    navigator: {
      wakeLock: {
        async request(kind) {
          assert.equal(kind, "screen");
          webRequests += 1;
          return {
            addEventListener() {},
            async release() { released = true; },
          };
        },
      },
    },
  });
  webEnv.getState().AppSettings.load();
  webEnv.sandbox.toggleKeepScreenAwake();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(webRequests, 1);
  assert.equal(webEnv.elements.get("setWakeLockStatus").innerText, "Activo");
  webEnv.sandbox.toggleKeepScreenAwake();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(released, true);
  assert.equal(webEnv.elements.get("setWakeLockStatus").innerText, "Inactivo");
});

test("keep-alive session starts on connect, updates during recording, and auto-reconnects on transient drop", async () => {
  const keepAliveCalls = [];
  let connectAttempt = 0;
  let dropOnce = true;

  const mockElmTcp = {
    async connect(opts) {
      connectAttempt += 1;
      return { ok: true, host: opts.host, port: opts.port };
    },
    async sendCommand(opts) {
      if (opts.cmd === "ATI") return { ok: true, raw: "ELM327 v2.3" };
      if (opts.cmd === "0105") {
        if (dropOnce) {
          dropOnce = false;
          throw new Error("Socket cerrado por el adaptador");
        }
        return { ok: true, raw: "7E8 03 41 05 7B" };
      }
      return { ok: true, raw: "OK" };
    },
    async disconnect() {
      return { ok: true };
    },
  };

  const { sandbox, getState } = loadAppRuntimeSandbox({
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: {
        ElmTcp: mockElmTcp,
        ObdKeepAlive: {
          async startSession(opts) {
            keepAliveCalls.push(["start", opts]);
            return { ok: true };
          },
          async updateSession(opts) {
            keepAliveCalls.push(["update", opts]);
            return { ok: true };
          },
          async stopSession() {
            keepAliveCalls.push(["stop"]);
            return { ok: true };
          },
          addListener() {
            return { remove() {} };
          },
        },
      },
    },
  });

  getState().AppSettings.load();
  await sandbox.connectMode("wifi", { host: "192.168.0.10", port: 35000 });
  assert.ok(keepAliveCalls.some(([fn, opts]) => fn === "start" && opts.mode === "wifi"));

  await sandbox.startCsvLogging();
  assert.ok(keepAliveCalls.some(([fn, opts]) => fn === "update" && opts.recording === true));

  // Trigger a poll tick that hits a transient socket drop while recording
  await sandbox.runPollTick();
  let st = getState();
  assert.equal(st.isRecordingCsv, true);
  assert.ok(st.activeRecording !== null);
  assert.equal(connectAttempt >= 2, true);
  assert.equal(st.transportType, "wifi");

  // Capture a sample after recovery and verify normal recording continues
  await sandbox.runPollTick();
  st = getState();
  assert.ok(st.activeRecording.rows.length >= 1);

  await sandbox.stopCsvLogging();
  await sandbox.disconnectOBD(true);
  assert.equal(keepAliveCalls.at(-1)[0], "stop");
  sandbox.stopPolling();
});

test("manual disconnectOBD during in-flight pollIds does not trigger spurious auto-reconnect or connection-lost alert", async () => {
  const alerts = [];
  let releasePoll;
  const pollStarted = new Promise((res) => { releasePoll = res; });
  let finishPoll;
  const pollGate = new Promise((res) => { finishPoll = res; });

  const mockElmTcp = {
    async connect(opts) {
      return { ok: true, host: opts.host, port: opts.port };
    },
    async sendCommand(opts) {
      if (opts.cmd === "ATI") return { ok: true, raw: "ELM327 v2.3" };
      if (opts.cmd === "0105") {
        releasePoll();
        await pollGate;
        throw new Error("Socket cerrado por el adaptador");
      }
      return { ok: true, raw: "OK" };
    },
    async disconnect() {
      return { ok: true };
    },
  };

  const { sandbox, getState } = loadAppRuntimeSandbox({
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: {
        ElmTcp: mockElmTcp,
      },
    },
  });
  sandbox.showConnAlert = (msg, type) => alerts.push([msg, type]);

  getState().AppSettings.load();
  await sandbox.connectMode("wifi", { host: "192.168.0.10", port: 35000 });
  await sandbox.startCsvLogging();

  const pollPromise = sandbox.runPollTick();
  await pollStarted;

  await sandbox.disconnectOBD(false);
  finishPoll();
  await pollPromise;

  const st = getState();
  assert.equal(st.transportType, "disconnected");
  assert.equal(st.isRecordingCsv, true);
  assert.equal(alerts.some(([m]) => /Se perdió la conexión/i.test(m)), false);
  await sandbox.stopCsvLogging();
  sandbox.stopPolling();
});

test("uploadStoredRecordingToCloud chunks large recordings below 2 MiB and cleans up on mid-upload failure", async () => {
  const requests = [];
  const alerts = [];
  const rawRows = Array.from({ length: 14000 }, (_, idx) => ({
    ts: 1760000000 + idx,
    iso_time: "2026-12-13T18:05:47.000Z",
    direction: "tx_rx",
    module_code: "ECM",
    tx_id: "7E0",
    rx_id: "7E8",
    command: "010C",
    raw_response: `7E8 04 41 0C 1A F8 00 00 00 #${idx}`,
    status: "ok",
  }));

  const { sandbox } = loadAppRuntimeSandbox({
    Capacitor: { isNativePlatform: () => false, Plugins: {} },
  });
  sandbox.location = { protocol: "https:", hostname: "obd2.cognifycl.online", origin: "https://obd2.cognifycl.online" };
  sandbox.updateBackendBadge = () => {};
  sandbox.showConnAlert = (msg, type) => alerts.push([msg, type]);
  sandbox.OBDStorage.getRecording = async () => ({
    id: "rec_big_1",
    startedAt: "2026-12-13T18:05:47.000Z",
    vin: "KPA2022MUSSOD2201",
    rawRows,
  });
  sandbox.fetch = async (url, opts = {}) => {
    const method = opts.method || "GET";
    const bodyStr = opts.body || "";
    const parsed = bodyStr ? JSON.parse(bodyStr) : null;
    const prevTotal = requests
      .filter((r) => r.url.endsWith("/api/sessions/import-jsonl"))
      .reduce((acc, r) => acc + r.body.content.split("\n").filter(Boolean).length, 0);
    requests.push({ url, method, bodyBytes: Buffer.byteLength(bodyStr, "utf8"), body: parsed });
    if (url.endsWith("/api/sessions/import-jsonl")) {
      const lines = parsed.content.split("\n").filter(Boolean).length;
      return {
        ok: true,
        status: parsed.session_id ? 200 : 201,
        json: async () => ({
          ok: true,
          session_id: 77,
          imported_count: lines,
          total_imported_count: prevTotal + lines,
          status: parsed.finalize ? "closed" : "importing",
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, sessions: [] }) };
  };

  const btnEl = { disabled: false, innerText: "☁️ Subir a la nube" };
  await sandbox.uploadStoredRecordingToCloud("rec_big_1", btnEl);

  const importReqs = requests.filter((r) => r.url.endsWith("/api/sessions/import-jsonl"));
  assert.ok(importReqs.length >= 3, `Expected >=3 chunks, got ${importReqs.length}`);
  for (let i = 0; i < importReqs.length; i++) {
    assert.ok(importReqs[i].bodyBytes < 2 * 1024 * 1024, `Chunk ${i} exceeded 2 MiB`);
    assert.equal(importReqs[i].body.finalize, i === importReqs.length - 1);
    if (i === 0) {
      assert.equal(importReqs[i].body.session_id, undefined);
      assert.equal(importReqs[i].body.vin, "KPA2022MUSSOD2201");
    } else {
      assert.equal(importReqs[i].body.session_id, 77);
    }
  }
  assert.equal(btnEl.disabled, false);
  assert.equal(btnEl.innerText, "☁️ Subir a la nube");
  assert.ok(alerts.some(([m, t]) => t === "success" && m.includes("Sesión #77") && m.includes("14000 tramas")));

  // Failure on chunk 2 should clean up partial session #88 via DELETE
  const cleanupReqs = [];
  let callIdx = 0;
  sandbox.fetch = async (url, opts = {}) => {
    cleanupReqs.push({ url, method: opts.method || "GET" });
    if (url.endsWith("/api/sessions/import-jsonl")) {
      callIdx += 1;
      if (callIdx === 1) {
        return { ok: true, status: 201, json: async () => ({ ok: true, session_id: 88, imported_count: 1 }) };
      }
      return { ok: false, status: 500, json: async () => ({ ok: false, error: "Error simulado en lote 2" }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  await assert.rejects(
    () => sandbox.uploadJsonlInChunks({
      content: rawRows.slice(0, 5000).map((r) => JSON.stringify(r)).join("\n"),
      filename: "fail.jsonl",
    }),
    /Error simulado en lote 2/
  );
  assert.ok(cleanupReqs.some((r) => r.method === "DELETE" && r.url.endsWith("/api/sessions/88")));
});

function loadAppLogger(extraSandbox = {}) {
  const code = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "app-logger.js"), "utf8");
  const listeners = new Map();
  const sandbox = {
    window: null,
    console,
    performance,
    Date,
    Math,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Map,
    Set,
    WeakSet,
    RegExp,
    Error,
    addEventListener: extraSandbox.omitAddEventListener
      ? undefined
      : (type, fn) => {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
    ...extraSandbox,
  };
  if (extraSandbox.omitAddEventListener) delete sandbox.addEventListener;
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox, { filename: "app-logger.js" });
  return { OBDAppLogger: sandbox.OBDAppLogger, listeners, sandbox };
}

test("OBDAppLogger enforces ring buffer, logOnce rate-limit, span timing, ingestExternal dedup, and safe sanitization", () => {
  const { OBDAppLogger, listeners } = loadAppLogger();
  assert.ok(OBDAppLogger, "window.OBDAppLogger should be defined");

  // Ring buffer eviction
  const ring = OBDAppLogger.createLogger(3);
  for (let i = 1; i <= 5; i++) {
    ring.info("test", `ev_${i}`, `msg ${i}`, { idx: i });
  }
  const items = ring.list();
  assert.equal(items.length, 3);
  assert.deepEqual(Array.from(items.map((x) => x.event)), ["ev_3", "ev_4", "ev_5"]);
  for (const it of items) {
    assert.ok(it.id);
    assert.equal(typeof it.ts, "number");
    assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(it.iso_time));
    assert.equal(it.level, "info");
    assert.equal(it.layer, "js");
    assert.equal(it.scope, "test");
  }

  // logOnce rate-limiting
  const a1 = ring.logOnce("tight_key", "warn", "decode", "bad_bytes", "first", { pid: "0105" }, 60000);
  const a2 = ring.logOnce("tight_key", "warn", "decode", "bad_bytes", "second", { pid: "0105" }, 60000);
  const a3 = ring.logOnce("other_key", "warn", "decode", "bad_bytes", "third", { pid: "010C" }, 60000);
  assert.ok(a1 !== null);
  assert.equal(a2, null);
  assert.ok(a3 !== null);

  // Span end & fail (once-only guard)
  const spOk = ring.span("connections", "connect_mode", "Connecting", { mode: "wifi" });
  const endEntry = spOk.end("Connected", { host: "192.168.0.10" });
  const dupEnd = spOk.end("Ignored");
  assert.equal(endEntry.level, "info");
  assert.equal(endEntry.event, "connect_mode");
  assert.equal(typeof endEntry.duration_ms, "number");
  assert.ok(endEntry.duration_ms >= 0);
  assert.equal(endEntry.data.host, "192.168.0.10");
  assert.equal(dupEnd, null);

  const spFail = ring.span("connections", "connect_mode", "Connecting", { mode: "ble" });
  const failEntry = spFail.fail(new Error("GATT timeout"), { address: "AA:BB" });
  assert.equal(failEntry.level, "error");
  assert.equal(failEntry.event, "connect_mode_error");
  assert.equal(typeof failEntry.duration_ms, "number");
  assert.match(failEntry.message, /GATT timeout/);

  // Cyclic & large payload sanitization
  const cyclic = { ok: true, big: "X".repeat(3500) };
  cyclic.self = cyclic;
  const sanEntry = ring.info("san", "payload", "Testing", cyclic);
  assert.equal(sanEntry.data.self, "[Circular]");
  assert.ok(sanEntry.data.big.length <= 2048);

  // ingestExternal dedup + exportJsonl + list filter
  const buf = OBDAppLogger.createLogger(50);
  const ext1 = [
    { id: "nat_1", iso_time: "2026-12-15T01:00:00.000Z", level: "info", scope: "ElmTcp", event: "tcp_connect", message: "Connected" },
    { id: "nat_1", iso_time: "2026-12-15T01:00:00.000Z", level: "info", scope: "ElmTcp", event: "tcp_connect", message: "Connected" },
    { iso_time: "2026-12-15T01:00:01.000Z", level: "error", scope: "ElmBluetooth", event: "gatt_err", message: "Disconnected" },
  ];
  const added1 = buf.ingestExternal(ext1, "android");
  const added2 = buf.ingestExternal([
    { id: "nat_1", iso_time: "2026-12-15T01:00:00.000Z", level: "info", scope: "ElmTcp", event: "tcp_connect", message: "Connected" },
    { iso_time: "2026-12-15T01:00:01.000Z", level: "error", scope: "ElmBluetooth", event: "gatt_err", message: "Disconnected" },
    { id: "nat_2", iso_time: "2026-12-15T01:00:02.000Z", level: "warn", scope: "KeepAlive", event: "tick", message: "Slow" },
  ], "android");
  assert.equal(added1, 2);
  assert.equal(added2, 1);
  assert.equal(buf.list({ layer: "android", level: "error" }).length, 1);

  const jsonl = buf.exportJsonl();
  const parsedLines = jsonl.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(parsedLines.length, 3);

  // Global window error & unhandledrejection hooks installed without swallowing
  assert.equal(listeners.get("error")?.length, 1);
  assert.equal(listeners.get("unhandledrejection")?.length, 1);
  let prevented = false;
  listeners.get("error")[0]({
    message: "ReferenceError: foo",
    filename: "app.js",
    lineno: 42,
    colno: 7,
    preventDefault() { prevented = true; },
  });
  listeners.get("unhandledrejection")[0]({
    reason: new Error("Async boom"),
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, false);
  const runtimeErrors = OBDAppLogger.list({ scope: "runtime", level: "error" });
  assert.equal(runtimeErrors.length, 2);
  assert.equal(runtimeErrors[0].event, "window_error");
  assert.equal(runtimeErrors[1].event, "unhandled_rejection");
});

test("OBDCore.setTraceHook receives parseElmFrames errors/NRCs/malformed chunks and decodeSignal failures", () => {
  const core = loadOBDCore();
  const events = [];
  core.setTraceHook((ev) => events.push(ev));

  core.parseElmFrames("7E8 03 7F 22 31\nNO DATA\n7E8 25 AA BB CC");
  assert.ok(events.some((e) => e.event === "elm_error_marker"));
  assert.ok(events.some((e) => e.event === "uds_negative_response"));
  assert.ok(events.some((e) => e.event === "isotp_malformed"));

  core.decodeSignal(null, ["01"]);
  core.decodeSignal({ signal_key: "TEST_SHORT", min_bytes: 4, bix: 0, bit_len: 8 }, ["01"]);
  assert.ok(events.some((e) => e.event === "decode_signal_missing_def"));
  assert.ok(events.some((e) => e.event === "decode_signal_short_bytes" && e.data?.signal_key === "TEST_SHORT"));

  core.setTraceHook(null);
});

test("Session recording attaches appLogs, drains native logs, logs poll errors, and uploads appLogs in batches", async () => {
  const { OBDAppLogger } = loadAppLogger({ omitAddEventListener: true });
  let nativeListener = null;
  let pollShouldFail = false;
  const requests = [];

  const mockElmTcp = {
    async connect(opts) {
      return { ok: true, host: opts.host, port: opts.port };
    },
    async sendCommand(opts) {
      if (opts.cmd === "ATI") return { ok: true, raw: "ELM327 v2.3" };
      if (opts.cmd === "0105") return { ok: true, raw: "7E8 03 41 05 7B" };
      return { ok: true, raw: "OK" };
    },
    async disconnect() {
      return { ok: true };
    },
  };

  const mockKeepAlive = {
    async startSession() { return { ok: true }; },
    async updateSession() { return { ok: true }; },
    async stopSession() { return { ok: true }; },
    async getNativeLogs() {
      return {
        ok: true,
        logs: [
          { id: "ka_1", iso_time: new Date().toISOString(), level: "info", scope: "ObdKeepAlive", event: "service_started", message: "Foreground active" },
        ],
      };
    },
    addListener(eventName, fn) {
      if (eventName === "nativeLog") nativeListener = fn;
      return { remove() {} };
    },
  };

  const { sandbox, getState } = loadAppRuntimeSandbox({
    OBDAppLogger,
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: {
        ElmTcp: mockElmTcp,
        ObdKeepAlive: mockKeepAlive,
      },
    },
  });

  try {
    sandbox.OBDCore.setTraceHook((ev) => OBDAppLogger.log(ev.level, ev.scope, ev.event, ev.message, ev.data));
    getState().AppSettings.load();

    await sandbox.connectMode("wifi", { host: "192.168.0.10", port: 35000 });
    assert.ok(OBDAppLogger.list({ layer: "android" }).some((e) => e.id === "ka_1"));
    assert.ok(OBDAppLogger.list({ scope: "connections", event: "connect_mode" }).length >= 1);

    if (nativeListener) {
      nativeListener({ id: "ka_live_2", iso_time: new Date().toISOString(), level: "warn", scope: "ElmTcp", event: "socket_retry", message: "Retrying" });
    }

    await sandbox.startCsvLogging();
    await sandbox.runPollTick();

    const savedPollIds = sandbox.OBDTransports.CapacitorTcpTransport.prototype.pollIds;
    sandbox.OBDTransports.CapacitorTcpTransport.prototype.pollIds = async () => {
      if (pollShouldFail) throw new Error("Simulated poll failure");
    };
    pollShouldFail = true;
    await sandbox.runPollTick();
    sandbox.OBDTransports.CapacitorTcpTransport.prototype.pollIds = savedPollIds;
    assert.ok(OBDAppLogger.list({ scope: "connections", event: "poll_tick_error", level: "error" }).length >= 1);

    const savedRecs = new Map();
    sandbox.OBDStorage.saveRecording = async (rec) => { savedRecs.set(rec.id, JSON.parse(JSON.stringify(rec))); };
    sandbox.OBDStorage.getRecording = async (id) => savedRecs.get(id) || null;

    await sandbox.stopCsvLogging();
    const [savedRec] = Array.from(savedRecs.values());
    assert.ok(savedRec);
    assert.ok(Array.isArray(savedRec.appLogs) && savedRec.appLogs.length >= 3);
    assert.ok(savedRec.appLogs.some((e) => e.id === "ka_1"));
    assert.ok(savedRec.appLogs.some((e) => e.event === "recording_started"));
    assert.ok(savedRec.appLogs.some((e) => e.event === "recording_stopped"));

    const bigAppLogs = Array.from({ length: 620 }, (_, i) => ({
      id: `app_${i}`,
      ts: 1760000000 + i,
      iso_time: "2026-12-15T01:00:00.000Z",
      level: "info",
      layer: "js",
      scope: "test",
      event: "tick",
      message: `msg ${i}`,
      duration_ms: null,
      data: null,
    }));
    savedRecs.set("rec_logs_batch", {
      id: "rec_logs_batch",
      startedAt: "2026-12-15T01:00:00.000Z",
      vin: "KPA2022MUSSOD2201",
      rawRows: [{ ts: 1760000000, iso_time: "2026-12-15T01:00:00.000Z", cmd: "0105", raw: "7E8 03 41 05 7B" }],
      appLogs: bigAppLogs,
    });
    sandbox.location = { protocol: "https:", hostname: "obd2.cognifycl.online", origin: "https://obd2.cognifycl.online" };
    sandbox.updateBackendBadge = () => {};
    sandbox.fetch = async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      requests.push({ url, method: opts.method || "GET", body });
      if (url.endsWith("/api/sessions/import-jsonl")) {
        return { ok: true, status: 201, json: async () => ({ ok: true, session_id: 99, imported_count: 1, total_imported_count: 1 }) };
      }
      if (url.endsWith("/api/sessions/99/app-logs")) {
        return { ok: true, status: 201, json: async () => ({ ok: true, inserted: body?.logs?.length || 0 }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, sessions: [] }) };
    };

    await sandbox.uploadStoredRecordingToCloud("rec_logs_batch");
    const appLogPosts = requests.filter((r) => r.url.endsWith("/api/sessions/99/app-logs"));
    assert.equal(appLogPosts.length, 2);
    assert.equal(appLogPosts[0].body.logs.length, 500);
    assert.equal(appLogPosts[1].body.logs.length, 120);

    // Older server returning 404 on /app-logs must not fail raw upload
    const alerts404 = [];
    sandbox.showConnAlert = (msg, type) => alerts404.push([msg, type]);
    sandbox.fetch = async (url) => {
      if (url.endsWith("/api/sessions/import-jsonl")) {
        return { ok: true, status: 201, json: async () => ({ ok: true, session_id: 100, imported_count: 1, total_imported_count: 1 }) };
      }
      if (url.endsWith("/api/sessions/100/app-logs")) {
        return { ok: false, status: 404, json: async () => ({ ok: false, error: "Not found" }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, sessions: [] }) };
    };
    await sandbox.uploadStoredRecordingToCloud("rec_logs_batch");
    assert.ok(alerts404.some(([m, t]) => t === "success" && m.includes("Sesión #100")));

    await sandbox.disconnectOBD(true);
  } finally {
    sandbox.stopPolling();
  }
});

test("issue #1: extended reconnect backoff, CSV gap marker, and rowsToCsv header union", async () => {
  let connectAttempt = 0;
  let failConnectCount = 5;
  let dropPoll = true;

  const mockElmTcp = {
    async connect(opts) {
      connectAttempt += 1;
      // Initial connect succeeds; reconnect attempts 1..4 fail, attempt 5 succeeds (>4 old max!)
      if (connectAttempt >= 2 && failConnectCount > 0) {
        failConnectCount -= 1;
        throw new Error("Adapter still rebooting");
      }
      return { ok: true, host: opts.host, port: opts.port };
    },
    async sendCommand(opts) {
      if (opts.cmd === "ATI") return { ok: true, raw: "ELM327 v2.3" };
      if (opts.cmd === "0105") {
        if (dropPoll) {
          dropPoll = false;
          throw new Error("Socket cerrado por el adaptador");
        }
        return { ok: true, raw: "7E8 03 41 05 7B" };
      }
      return { ok: true, raw: "OK" };
    },
    async disconnect() {
      return { ok: true };
    },
  };

  const { sandbox, getState } = loadAppRuntimeSandbox({
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: { ElmTcp: mockElmTcp },
    },
  });

  try {
    // Default schedule must exceed old ~5.2s limit
    assert.ok(Array.isArray(sandbox.AUTO_RECONNECT_DELAYS));
    const totalMs = sandbox.AUTO_RECONNECT_DELAYS.reduce((a, b) => a + b, 0);
    assert.ok(totalMs >= 30000, `Expected reconnect backoff >= 30000ms, got ${totalMs}`);
    assert.ok(sandbox.AUTO_RECONNECT_DELAYS.length >= 6);

    // Speed up delays in test runtime while testing >4 retry attempts & CSV gap marker
    sandbox.AUTO_RECONNECT_DELAYS.splice(0, sandbox.AUTO_RECONNECT_DELAYS.length, 5, 5, 10, 10, 10, 10, 10, 10);

    getState().AppSettings.load();
    await sandbox.connectMode("wifi", { host: "192.168.0.10", port: 35000 });
    await sandbox.startCsvLogging();
    // Normal sample first
    dropPoll = false;
    await sandbox.runPollTick();
    // Next tick drops and takes 6 reconnect attempts (would fail under old 4-attempt limit!)
    dropPoll = true;
    await sandbox.runPollTick();

    const st = getState();
    assert.equal(st.transportType, "wifi");
    assert.equal(st.isRecordingCsv, true);
    assert.ok(st.activeRecording.rows.some((r) => r._event === "reconnect_ok" && typeof r._gap_ms === "number"));

    // rowsToCsv must include _event, _gap_ms, and any extra columns added in later rows
    const csv = sandbox.rowsToCsv([
      { Timestamp: "t1", "0105": 83 },
      { Timestamp: "t2", _event: "reconnect_ok", _gap_ms: 1234 },
      { Timestamp: "t3", "0105": 84, EXTRA_PID: 99 },
    ]);
    const headerLine = csv.split("\n")[0];
    assert.ok(headerLine.includes("_event"));
    assert.ok(headerLine.includes("_gap_ms"));
    assert.ok(headerLine.includes("EXTRA_PID"));

    await sandbox.stopCsvLogging();
    await sandbox.disconnectOBD(true);
  } finally {
    sandbox.stopPolling();
  }
});

test("Etapa 1: J1850, ISO 9141-2, MS-CAN, SW-CAN, and J1939 metadata, parsing, switching, and discovery", async () => {
  const core = loadOBDCore();
  for (const code of ["ATSP1", "ATSP2", "ATSPA", "ATSPB", "ATSPC", "STP53", "STP54", "STP63", "STP64"]) {
    assert.ok(core.BUS_PROTOCOLS[code], `Missing BUS_PROTOCOLS.${code}`);
  }

  const pPwm = core.parseElmFrames("41 6B 10 41 0C 0F A0 7A");
  assert.deepEqual(Array.from(pPwm.by_rx_id["10"].payload), ["41", "0C", "0F", "A0"]);

  const p016b = core.parseElmFrames("41 6B 03 00 96");
  assert.deepEqual(Array.from(p016b.by_rx_id["DEFAULT"].payload), ["41", "6B", "03", "00", "96"]);
  assert.deepEqual(Array.from(core.extractDataBytes("41 6B 03 00 96", "41", "6B")), ["03", "00", "96"]);

  const pVpw = core.parseElmFrames("6C F1 10 62 F1 90 31 32 33 A5");
  assert.deepEqual(Array.from(pVpw.by_rx_id["10"].payload), ["62", "F1", "90", "31", "32", "33"]);

  const p9141 = core.parseElmFrames("68 6A 10 41 05 7B 55");
  assert.deepEqual(Array.from(p9141.by_rx_id["10"].payload), ["41", "05", "7B"]);

  assert.deepEqual(
    Array.from(core.buildModuleSwitchCmds({ protocol: "j1850_vpw", bus_protocol: "ATSP2", tx_id: "10" })),
    ["ATSP2", "ATH1", "ATAL", "ATSH 6C10F1"]
  );
  assert.deepEqual(
    Array.from(core.buildModuleSwitchCmds({ protocol: "ms_can", bus_protocol: "STP53", tx_id: "726", rx_id: "72E" })),
    ["STP 53", "ATH1", "ATAL", "ATCAF1", "ATSH 726", "ATCRA 72E"]
  );
  assert.deepEqual(
    Array.from(core.buildModuleSwitchCmds({ protocol: "sw_can", bus_protocol: "STP63", tx_id: "244", rx_id: "644" })),
    ["STP 63", "ATH1", "ATAL", "ATCAF1", "ATSH 244", "ATCRA 644"]
  );

  let sh = "";
  const resMs = await core.discoverEcus(async (cmd) => {
    const c = cmd.trim().toUpperCase();
    if (c.startsWith("ATSH ")) {
      sh = c.split(/\s+/)[1];
      return "OK";
    }
    if (sh === "726" && c === "1001") return "72E 02 50 01";
    if (sh === "726" && c === "22F197") return "72E 06 62 F1 97 42 43 4D";
    return "NO DATA";
  }, "ms_can", null, 200);
  assert.equal(resMs.ok, true);
  assert.equal(resMs.bus_protocol, "STP53");
  assert.equal(resMs.ecus[0].tx_id, "726");
  assert.equal(resMs.ecus[0].rx_id, "72E");
  assert.equal(resMs.ecus[0].suggested_code, "BCM");
});

test("Etapa 1: DirectELMEngine.initELM fingerprints STN/ATH1/ATDPN, RawBusBuffer stores bus_protocol/dialect, and WebSerial supports high baud", async () => {
  const sent = [];
  const mockElmTcp = {
    async connect(opts) {
      return { ok: true, host: opts.host, port: opts.port };
    },
    async sendCommand(opts) {
      const cmd = String(opts.cmd || "").trim().toUpperCase();
      sent.push(cmd);
      if (cmd === "ATZ") return { ok: true, raw: "ELM327 v2.3" };
      if (cmd === "ATI") return { ok: true, raw: "ELM327 v2.3" };
      if (cmd === "STI") return { ok: true, raw: "vLinker FS v2.2.92" };
      if (cmd === "ATDP") return { ok: true, raw: "AUTO, ISO 15765-4 (CAN 11/500)" };
      if (cmd === "ATDPN") return { ok: true, raw: "A6" };
      if (cmd === "ATRV") return { ok: true, raw: "13.9V" };
      if (cmd === "0100") return { ok: true, raw: "7E8 06 41 00 BE 3E B8 11" };
      return { ok: true, raw: "OK" };
    },
    async disconnect() {
      return { ok: true };
    },
  };

  const { sandbox } = loadAppRuntimeSandbox({
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: { ElmTcp: mockElmTcp },
    },
  });
  sandbox.OBDTransports.rawBusBuffer.clear();

  const tcp = new sandbox.OBDTransports.CapacitorTcpTransport();
  const connRes = await tcp.connect("192.168.0.10", 35000);
  assert.equal(connRes.ok, true);
  assert.ok(sent.includes("ATH1"), "initELM must send ATH1");
  assert.ok(sent.includes("ATDPN"), "initELM must send ATDPN");
  assert.ok(sent.includes("STI"), "initELM must send STI");
  assert.equal(tcp.busProtocol, "ATSP6");
  assert.equal(tcp.dialect, "stn");
  assert.equal(tcp.adapterCapabilities?.supports_stn, true);
  assert.equal(tcp.adapterCapabilities?.adapter_family, "vlinker");
  assert.equal(tcp.protocol, "AUTO, ISO 15765-4 (CAN 11/500)");

  const bufEntries = sandbox.OBDTransports.rawBusBuffer.list();
  assert.ok(bufEntries.some((e) => e.bus_protocol === "ATSP6" && e.dialect === "stn"));
  const csv = sandbox.OBDTransports.rawBusBuffer.exportCsv(bufEntries);
  assert.ok(csv.split("\n")[0].includes("bus_protocol"));
  assert.ok(csv.split("\n")[0].includes("dialect"));

  // WebSerial high-baud support
  const openedRates = [];
  const serialReads = [];
  let cancelled = false;
  const fakePort = {
    async open(opts) {
      openedRates.push(opts.baudRate);
      serialReads.length = 0;
      cancelled = false;
    },
    async close() {
      cancelled = true;
    },
    writable: {
      getWriter() {
        return {
          async write(chunk) {
            const cmd = new TextDecoder().decode(chunk).trim().toUpperCase();
            if (cmd === "ATZ") serialReads.push("ELM327 v2.3\r>");
            else if (cmd === "STI") serialReads.push("STN2120 v5.8.1\r>");
            else if (cmd === "ATDP") serialReads.push("ISO 15765-4 (CAN 11/500)\r>");
            else if (cmd === "ATDPN") serialReads.push("6\r>");
            else if (cmd === "ATRV") serialReads.push("14.0V\r>");
            else if (cmd === "0100") serialReads.push("7E8 06 41 00 BE 3E B8 11\r>");
            else serialReads.push("OK\r>");
          },
          releaseLock() {},
        };
      },
    },
    readable: {
      getReader() {
        return {
          async read() {
            while (!serialReads.length && !cancelled) {
              await new Promise((r) => setTimeout(r, 2));
            }
            if (cancelled) return { value: undefined, done: true };
            const next = serialReads.shift();
            return { value: new TextEncoder().encode(next), done: false };
          },
          async cancel() {
            cancelled = true;
          },
          releaseLock() {},
        };
      },
    },
  };
  const serialSandbox = loadTransportsSandbox({
    navigator: {
      serial: {
        async requestPort() {
          return fakePort;
        },
      },
    },
  });
  const ser = new serialSandbox.OBDTransports.WebSerialTransport();
  const serRes = await ser.connect(500000);
  assert.equal(serRes.ok, true, serRes.message);
  assert.equal(openedRates[0], 500000);
  assert.equal(ser.adapterCapabilities?.supports_stn, true);
  await ser.disconnect();
});

test("Etapa 2: SLCAN and passive ATMA/STM frame codecs match Python parity", () => {
  const core = loadOBDCore();
  assert.equal(core.SLCAN_BAUD_CMDS[500], "S6");
  assert.equal(core.SLCAN_BAUD_CMDS[250], "S5");

  const f11 = core.parseSlcanFrame("t7E8804410C0FA0000000");
  assert.equal(f11.can_id, "7E8");
  assert.equal(f11.extended, false);
  assert.equal(f11.dlc, 8);
  assert.deepEqual(Array.from(f11.data), ["04", "41", "0C", "0F", "A0", "00", "00", "00"]);

  const fTs = core.parseSlcanFrame("t1232AABB01A4");
  assert.equal(fTs.can_id, "123");
  assert.equal(fTs.timestamp_hex, "01A4");
  assert.deepEqual(Array.from(fTs.data), ["AA", "BB"]);

  const f29 = core.parseSlcanFrame("T18DAF1108037F2231AAAAAAAA");
  assert.equal(f29.can_id, "18DAF110");
  assert.equal(f29.extended, true);
  assert.deepEqual(Array.from(f29.data.slice(0, 4)), ["03", "7F", "22", "31"]);

  assert.equal(core.parseSlcanFrame("OK"), null);
  assert.equal(
    core.encodeSlcanFrame("7DF", ["02", "01", "0C", "00", "00", "00", "00", "00"]),
    "t7DF802010C0000000000"
  );
  assert.equal(core.encodeSlcanFrame("18DB33F1", ["02", "09", "02"]), "T18DB33F13020902");

  const m11 = core.parseElmMonitorLine("0CF 80 12 34 00 FF 1A 2B 3C");
  assert.equal(m11.can_id, "0CF");
  assert.equal(m11.extended, false);
  assert.equal(m11.dlc, 8);
  assert.equal(core.parseElmMonitorLine("STOPPED"), null);
});

test("Etapa 2: OBDStorage incremental raw_chunks >2000 rows, SLCANTransport, and ELM/STN passive monitor", async () => {
  // 1. OBDStorage incremental chunk persistence (>2000 rows without RAM ring cap loss)
  const storageCode = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "storage.js"), "utf8");
  const lsMap = new Map();
  const stSandbox = {
    window: null,
    indexedDB: null,
    localStorage: {
      getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
      setItem: (k, v) => lsMap.set(k, String(v)),
      removeItem: (k) => lsMap.delete(k),
    },
    console,
    JSON,
    Array,
    Object,
    String,
    Number,
    Date,
    Promise,
    Error,
  };
  stSandbox.window = stSandbox;
  vm.runInNewContext(storageCode, stSandbox, { filename: "storage.js" });
  assert.equal(typeof stSandbox.OBDStorage.appendRawChunk, "function");
  assert.equal(typeof stSandbox.OBDStorage.getRawChunks, "function");
  assert.equal(typeof stSandbox.OBDStorage.deleteRawChunks, "function");

  const recId = "rec_chunk_test";
  const batchA = Array.from({ length: 1200 }, (_, i) => ({ cmd: "MON", raw: `0CF ${i}`, iso_time: `2026-12-15T00:00:${String(i % 60).padStart(2, "0")}Z` }));
  const batchB = Array.from({ length: 1300 }, (_, i) => ({ cmd: "MON", raw: `180 ${i}`, iso_time: `2026-12-15T00:01:${String(i % 60).padStart(2, "0")}Z` }));
  await stSandbox.OBDStorage.appendRawChunk(recId, batchA);
  await stSandbox.OBDStorage.appendRawChunk(recId, batchB);
  const allChunks = await stSandbox.OBDStorage.getRawChunks(recId);
  assert.equal(allChunks.length, 2500);
  await stSandbox.OBDStorage.deleteRawChunks(recId);
  assert.equal((await stSandbox.OBDStorage.getRawChunks(recId)).length, 0);

  // 2. SLCANTransport over Web Serial: C/S6/O init, 010C query, and passive monitor
  const slcanSent = [];
  const slcanQueue = [];
  let slcanCancelled = false;
  const fakeSlcanPort = {
    async open() {
      slcanQueue.length = 0;
      slcanCancelled = false;
    },
    async close() {
      slcanCancelled = true;
    },
    writable: {
      getWriter() {
        return {
          async write(chunk) {
            const line = new TextDecoder().decode(chunk).trim();
            slcanSent.push(line);
            if (line === "V") {
              slcanQueue.push("V1013\r");
            } else if (line === "C" || line === "S6" || line === "O" || line === "L") {
              slcanQueue.push("\r");
            } else if (line.startsWith("t7DF802010C")) {
              slcanQueue.push("t7E8804410C12C0000000\r");
            }
          },
          releaseLock() {},
        };
      },
    },
    readable: {
      getReader() {
        return {
          async read() {
            while (!slcanQueue.length && !slcanCancelled) {
              await new Promise((r) => setTimeout(r, 2));
            }
            if (slcanCancelled) return { value: undefined, done: true };
            return { value: new TextEncoder().encode(slcanQueue.shift()), done: false };
          },
          async cancel() {
            slcanCancelled = true;
          },
          releaseLock() {},
        };
      },
    },
  };

  const slSandbox = loadTransportsSandbox({
    navigator: { serial: { async requestPort() { return fakeSlcanPort; } } },
  });
  assert.equal(typeof slSandbox.OBDTransports.SLCANTransport, "function");
  const slcan = new slSandbox.OBDTransports.SLCANTransport();
  const cRes = await slcan.connect({ interfaceType: "serial", baudRate: 115200, canBaud: 500 });
  assert.equal(cRes.ok, true, cRes.message);
  assert.deepEqual(slcanSent.slice(0, 4), ["C", "V", "S6", "O"]);
  assert.equal(slcan.dialect, "slcan");
  assert.equal(slcan.adapterVersion, "SLCAN V1013");

  await slcan.pollIds(["010C"]);
  assert.equal(slcan.latest["010C"]?.value, 1200);

  const monFrames = [];
  await slcan.startBusMonitor({ filterIds: ["0CF"], onFrame: (fr) => monFrames.push(fr) });
  slcanQueue.push("t0CF81122334455667788\rt1808AABBCCDDEEFF0011\r");
  await new Promise((r) => setTimeout(r, 30));
  await slcan.stopBusMonitor();
  assert.equal(monFrames.length, 1);
  assert.equal(monFrames[0].can_id, "0CF");
  await slcan.disconnect();
  assert.ok(slcanSent.includes("C"));

  // 3. WebSerialTransport STN passive monitor (STFAC / STFAP / STM -> parsed frames -> abort \r)
  const stnSent = [];
  const stnQueue = [];
  let stnCancelled = false;
  const fakeStnPort = {
    async open() {
      stnQueue.length = 0;
      stnCancelled = false;
    },
    async close() {
      stnCancelled = true;
    },
    writable: {
      getWriter() {
        return {
          async write(chunk) {
            const rawStr = new TextDecoder().decode(chunk);
            const cmd = rawStr.trim();
            if (cmd) stnSent.push(cmd);
            if (cmd === "ATZ") stnQueue.push("ELM327 v1.5\r\n>");
            else if (cmd === "STI") stnQueue.push("STN2120 v5.6.1\r\n>");
            else if (cmd === "ATDP") stnQueue.push("ISO 15765-4 CAN\r\n>");
            else if (cmd === "ATDPN") stnQueue.push("6\r\n>");
            else if (cmd === "ATRV") stnQueue.push("12.6V\r\n>");
            else if (cmd === "STM") stnQueue.push("0CF 11 22 33 44 55 66 77 88\r\n>");
            else if (rawStr === "\r") stnQueue.push("STOPPED\r\n>");
            else stnQueue.push("OK\r\n>");
          },
          releaseLock() {},
        };
      },
    },
    readable: {
      getReader() {
        return {
          async read() {
            while (!stnQueue.length && !stnCancelled) {
              await new Promise((r) => setTimeout(r, 2));
            }
            if (stnCancelled) return { value: undefined, done: true };
            return { value: new TextEncoder().encode(stnQueue.shift()), done: false };
          },
          async cancel() { stnCancelled = true; },
          releaseLock() {},
        };
      },
    },
  };
  const stnSandbox = loadTransportsSandbox({
    navigator: { serial: { async requestPort() { return fakeStnPort; } } },
  });
  const ser = new stnSandbox.OBDTransports.WebSerialTransport();
  await ser.connect(115200);
  const stnFrames = [];
  const monRes = await ser.startBusMonitor({ filterIds: ["0CF"], onFrame: (fr) => stnFrames.push(fr) });
  assert.equal(monRes.ok, true);
  assert.equal(monRes.command, "STM");
  await new Promise((r) => setTimeout(r, 25));
  await ser.stopBusMonitor();
  await ser.disconnect();
  assert.ok(stnSent.includes("STFAC"));
  assert.ok(stnSent.includes("STFAP 0CF,7FF"));
  assert.ok(stnSent.includes("STM"));
  assert.equal(stnFrames.length, 1);
  assert.equal(stnFrames[0].can_id, "0CF");

  // 4. WiFiBridgeTransport passive monitor ingests frames & normalizes total_count/filter_ids
  const bridgeUrls = [];
  const wfSandbox = loadTransportsSandbox({
    fetch: async (url) => {
      bridgeUrls.push(String(url));
      if (String(url).includes("/api/monitor/start")) {
        return {
          ok: true,
          async json() {
            return { ok: true, active: true, mode: "slcan", dialect: "slcan", filter_ids: ["0CF"] };
          },
        };
      }
      if (String(url).includes("/api/monitor/status")) {
        const sinceMatch = String(url).match(/since=(\d+)/);
        const sinceVal = sinceMatch ? Number(sinceMatch[1]) : 0;
        const frames = sinceVal < 2
          ? [
              { seq: 1, ts: 10.1, iso_time: "2026-12-15T00:00:01Z", can_id: "0CF", payload_hex: "80 12 34", raw: "0CF 80 12 34" },
              { seq: 2, ts: 10.2, iso_time: "2026-12-15T00:00:02Z", can_id: "0CF", payload_hex: "80 56 78", raw: "0CF 80 56 78" },
            ]
          : [];
        return {
          ok: true,
          async json() {
            return { ok: true, active: true, dialect: "slcan", bus_protocol: "SLCAN", total_count: 2, filter_ids: ["0CF"], frames };
          },
        };
      }
      if (String(url).includes("/api/monitor/stop")) {
        return {
          ok: true,
          async json() {
            return { ok: true, active: false, total_count: 2, filter_ids: ["0CF"], frames: [] };
          },
        };
      }
      return { ok: true, async json() { return { ok: true }; } };
    },
  });
  const wf = new wfSandbox.OBDTransports.WiFiBridgeTransport("http://127.0.0.1:8080");
  await wf.startBusMonitor({ filterIds: ["0CF"] });
  const st1 = await wf.getBusMonitorStatus();
  assert.equal(st1.count, 2);
  assert.equal(st1.total_count, 2);
  assert.deepEqual(st1.filters, ["0CF"]);
  assert.ok(bridgeUrls.some((u) => u.includes("since=0")));
  await wf.getBusMonitorStatus();
  assert.ok(bridgeUrls.some((u) => u.includes("since=2")));
  assert.equal(wf.rawBusBuffer.list().length, 2);
  const stopWf = await wf.stopBusMonitor();
  assert.equal(stopWf.status.count, 2);

  // 5. OBDStorage IndexedDB v1 -> v2 upgrade creates raw_chunks store + recId index preserving v1 recordings
  const createdStores = new Map();
  createdStores.set("recordings", { keyPath: "id", indexes: {}, rows: [{ id: "rec_legacy_v1", rawRows: [{ raw: "41 0C 10 00" }] }] });
  let nextChunkId = 1;
  const fakeDb = {
    objectStoreNames: {
      contains: (name) => createdStores.has(name),
    },
    createObjectStore(name, opts) {
      const store = { keyPath: opts.keyPath, indexes: {}, rows: [] };
      createdStores.set(name, store);
      return {
        createIndex(idxName) {
          store.indexes[idxName] = true;
        },
      };
    },
    transaction(storeNames) {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      const tx = {
        oncomplete: null,
        onerror: null,
        objectStore(name) {
          if (!names.includes(name) || !createdStores.has(name)) throw new Error(`Missing store ${name}`);
          const st = createdStores.get(name);
          return {
            add(val) {
              const rec = { ...val };
              if (st.keyPath === "chunkId" && rec.chunkId === undefined) rec.chunkId = nextChunkId++;
              st.rows.push(rec);
              const req = { onsuccess: null, onerror: null };
              queueMicrotask(() => { req.onsuccess?.({}); });
              return req;
            },
            index() {
              return {
                getAll(recIdVal) {
                  const req = { result: null, onsuccess: null, onerror: null };
                  queueMicrotask(() => {
                    req.result = st.rows.filter((r) => r.recId === recIdVal);
                    req.onsuccess?.({});
                  });
                  return req;
                },
              };
            },
          };
        },
      };
      queueMicrotask(() => { tx.oncomplete?.({}); });
      return tx;
    },
  };
  const idbSandbox = {
    window: null,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    indexedDB: {
      open(_name, version) {
        assert.equal(version, 2);
        const req = { result: fakeDb, onupgradeneeded: null, onsuccess: null, onerror: null };
        queueMicrotask(() => {
          req.onupgradeneeded?.({ target: { result: fakeDb } });
          req.onsuccess?.({ target: { result: fakeDb } });
        });
        return req;
      },
    },
    console, JSON, Array, Object, String, Number, Date, Promise, Error,
  };
  idbSandbox.window = idbSandbox;
  vm.runInNewContext(storageCode, idbSandbox, { filename: "storage.js" });
  await idbSandbox.OBDStorage.appendRawChunk("rec_legacy_v1", [{ raw: "t0CF811223344" }]);
  assert.ok(createdStores.has("raw_chunks"));
  assert.ok(createdStores.get("raw_chunks").indexes.recId);
  assert.equal((await idbSandbox.OBDStorage.getRawChunks("rec_legacy_v1")).length, 1);
  assert.equal(createdStores.get("recordings").rows.length, 1);
});

test("Etapa 3: OBDCore.parseDbc parity (Intel/Motorola/VAL_/CM_/29-bit) and ProfileStore.importDbcSignals", async () => {
  const sampleDbc = `VERSION ""
BO_ 207 ENGINE_DATA: 8 ECM
 SG_ EngineRPM : 7|16@0+ (0.25,0) [0|8000] "rpm" Vector__XXX
 SG_ OilTemp : 16|8@1- (1,-40) [-40|215] "C" Vector__XXX
 SG_ GearState : 31|4@0+ (1,0) [0|15] "" Vector__XXX

BO_ 2566844926 J1939_EEC1: 8 ECM
 SG_ EngSpeed29 : 24|16@1+ (0.125,0) [0|8031.875] "rpm" Vector__XXX

CM_ SG_ 207 EngineRPM "Engine rotational speed from CAN bus";
VAL_ 207 GearState 0 "Park" 3 "Drive" 4 "Reverse" ;
`;

  assert.equal(typeof OBDCore.parseDbc, "function");
  const parsed = OBDCore.parseDbc(sampleDbc);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.messages_parsed, 2);
  const byKey = Object.fromEntries(parsed.signals.map((s) => [s.signal_key, s]));
  assert.equal(byKey.CAN_0CF_ENGINERPM.command, "CAN:0CF");
  assert.equal(byKey.CAN_0CF_ENGINERPM.bix, 0);
  assert.equal(byKey.CAN_0CF_ENGINERPM.endian, "big");
  assert.equal(byKey.CAN_0CF_ENGINERPM.description, "Engine rotational speed from CAN bus");
  assert.equal(byKey.CAN_0CF_OILTEMP.endian, "little");
  assert.equal(byKey.CAN_0CF_OILTEMP.signed, 1);
  assert.equal(byKey.CAN_0CF_GEARSTATE.bix, 24);
  assert.deepEqual(JSON.parse(JSON.stringify(byKey.CAN_0CF_GEARSTATE.enum_map)), { 0: "Park", 3: "Drive", 4: "Reverse" });
  assert.ok(byKey.CAN_18FEF1FE_ENGSPEED29);

  const bytes = [0x17, 0x70, 0xEC, 0x35, 0x00, 0x00, 0x00, 0x00];
  assert.equal(OBDCore.decodeSignal(byKey.CAN_0CF_ENGINERPM, bytes), 1500);
  assert.equal(OBDCore.decodeSignal(byKey.CAN_0CF_OILTEMP, bytes), -60);
  assert.equal(OBDCore.decodeSignal(byKey.CAN_0CF_GEARSTATE, bytes), "Drive");

  // Offline ProfileStore.importDbcSignals on fresh sandbox
  const obd = loadOBDCore();
  obd.ProfileStore.backendAvailable = false;
  obd.ProfileStore.vehicles = {
    generic_obd2: {
      slug: "generic_obd2",
      name: "Universal OBD-II",
      modules: [],
      signals: [],
    },
  };
  obd.ProfileStore.activeSlug = "generic_obd2";
  const imp = await obd.ProfileStore.importDbcSignals("generic_obd2", sampleDbc);
  assert.equal(imp.ok, true);
  assert.equal(imp.signals_imported, 4);
  const sigs = obd.ProfileStore.getSignals("generic_obd2");
  assert.ok(sigs.some((s) => s.signal_key === "CAN_0CF_ENGINERPM"));
});

test("Etapa 3: OBDCore.reprocessRawEntries passive+OBD and DirectELMEngine live passive DBC decoding", async () => {
  const obd = loadOBDCore();
  obd.ProfileStore.backendAvailable = false;
  obd.ProfileStore.vehicles = {
    generic_obd2: {
      slug: "generic_obd2",
      name: "Universal OBD-II",
      modules: [],
      signals: [],
    },
  };
  obd.ProfileStore.activeSlug = "generic_obd2";
  const dbc = `BO_ 207 ENGINE_DATA: 8 ECM
 SG_ EngineRPM : 7|16@0+ (0.25,0) [0|8000] "rpm" Vector__XXX
 SG_ OilTemp : 16|8@1- (1,-40) [-40|215] "C" Vector__XXX
 SG_ GearState : 31|4@0+ (1,0) [0|15] "" Vector__XXX
VAL_ 207 GearState 3 "Drive" ;
`;
  await obd.ProfileStore.importDbcSignals("generic_obd2", dbc);
  assert.equal(typeof obd.reprocessRawEntries, "function");

  const re = obd.reprocessRawEntries([
    { iso_time: "2026-12-15T10:00:00Z", cmd: "0105", raw: "7E8 03 41 05 5A" },
    { iso_time: "2026-12-15T10:00:01Z", cmd: "MONITOR", rx_id: "0CF", raw: "0CF 17 70 EC 35 00 00 00 00", dialect: "slcan" },
    { iso_time: "2026-12-15T10:00:02Z", cmd: "MONITOR", rx_id: "180", raw: "180 AA BB", dialect: "slcan" },
  ], { vehicleSlug: "generic_obd2" });

  assert.equal(re.ok, true);
  assert.equal(re.summary.passive_frame_count, 2);
  assert.equal(re.signals["0105"].last, 50);
  assert.equal(re.signals.CAN_0CF_ENGINERPM.last, 1500);
  assert.equal(re.signals.CAN_0CF_OILTEMP.last, -60);
  assert.equal(re.signals.CAN_0CF_GEARSTATE.last, "Drive");
  assert.equal(re.passive_can["180"].count, 1);
  assert.ok(re.rows.some((r) => r.CAN_0CF_ENGINERPM === 1500 && r.CAN_0CF_OILTEMP === -60));

  // Live passive DBC decoding via DirectELMEngine._pushMonitorFrame inside transports sandbox
  const trSandbox = loadTransportsSandbox();
  trSandbox.OBDCore.ProfileStore.backendAvailable = false;
  trSandbox.OBDCore.ProfileStore.vehicles = {
    generic_obd2: {
      slug: "generic_obd2",
      name: "Universal OBD-II",
      modules: [],
      signals: [],
    },
  };
  trSandbox.OBDCore.ProfileStore.activeSlug = "generic_obd2";
  await trSandbox.OBDCore.ProfileStore.importDbcSignals("generic_obd2", dbc);
  const eng = new trSandbox.OBDTransports.DirectELMEngine();
  eng.vehicleSlug = "generic_obd2";
  eng._pushMonitorFrame({ can_id: "0CF", data: ["17", "70", "EC", "35", "00", "00", "00", "00"], payload_hex: "17 70 EC 35 00 00 00 00", raw: "t0CF81770EC3500000000" }, "slcan");
  assert.equal(eng.latest.CAN_0CF_ENGINERPM?.value, 1500);
  assert.equal(eng.latest.CAN_0CF_OILTEMP?.value, -60);
});

test("Live monitor defaults to compact list view with module/search/data filters, view toggle, and collapsible sections", () => {
  const storageMap = new Map();
  const elements = new Map();
  const makeEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        innerText: "",
        innerHTML: "",
        value: "",
        checked: false,
        style: {},
        children: [],
        attributes: {},
        className: "",
        classList: {
          _set: new Set(),
          add(...cls) { cls.forEach((c) => this._set.add(c)); },
          remove(...cls) { cls.forEach((c) => this._set.delete(c)); },
          toggle(c, force) {
            if (force === undefined) {
              if (this._set.has(c)) this._set.delete(c); else this._set.add(c);
            } else if (force) this._set.add(c); else this._set.delete(c);
          },
          contains(c) { return this._set.has(c); },
        },
        setAttribute(k, v) { this.attributes[k] = String(v); },
        getAttribute(k) { return this.attributes[k] ?? null; },
      });
    }
    return elements.get(id);
  };

  [
    "disconnectedHero", "btnToggleEmptySkeletons", "intakeLevelsEmptyNote", "intakeLevelsCollapseWrap",
    "intakeLevelsListWrap", "intakeLevelsTableBody", "intakeLevelsGrid", "thermalMiniGrid",
    "btnMonitorViewList", "btnMonitorViewCards", "monitorFilterModule", "monitorFilterSearch",
    "monitorFilterOnlyData", "monitorVisibleCount", "thermalControlBody", "btnToggleThermalSection",
    "dpfMonitorBody", "btnToggleDpfSection", "thermalChart", "boostDeltaPill",
    "val_0105", "mm_0105", "coolantBar", "coolantStatusTag", "thermalPhasePill", "coolantMainCard",
  ].forEach(makeEl);

  let thermalDrawCalls = 0;
  const obd = loadOBDCore();
  obd.ProfileStore.backendAvailable = false;
  obd.ProfileStore.vehicles = {
    test_veh: {
      slug: "test_veh",
      name: "Test Truck",
      modules: [{ code: "ECM", name: "Engine" }, { code: "TCM", name: "Transmission" }],
      signals: [
        { signal_key: "0105", command: "0105", module_code: "ECM", name: "Coolant Temp", short_name: "ECT", unit: "C", min_val: -20, max_val: 120, warn_high: 96, crit_high: 103 },
        { signal_key: "010C", command: "010C", module_code: "ECM", name: "Engine RPM", short_name: "RPM", unit: "rpm", min_val: 0, max_val: 6000 },
        { signal_key: "221100", command: "221100", module_code: "TCM", name: "Trans Oil Temp", short_name: "TFT", unit: "C", min_val: -20, max_val: 150, warn_high: 110, crit_high: 125 },
      ],
    },
  };
  obd.ProfileStore.activeSlug = "test_veh";

  const sandbox = {
    window: null,
    document: {
      documentElement: { classList: { toggle() {}, add() {}, remove() {} } },
      getElementById: (id) => {
        if (elements.has(id)) return elements.get(id);
        // Parse dynamic ml_row_<id> / ml_val_<id> / ml_mm_<id> / pa_card_<id> / pa_val_<id> / mm_<id> from rendered HTML
        for (const containerId of ["intakeLevelsTableBody", "intakeLevelsGrid", "thermalMiniGrid"]) {
          const html = elements.get(containerId)?.innerHTML || "";
          if (html.includes(`id="${id}"`)) return makeEl(id);
        }
        return null;
      },
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
    },
    OBDCore: obd,
    escapeHtml: (s) => String(s ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[m])),
    drawMultiSeriesChart: () => { thermalDrawCalls += 1; },
    drawThermalChart: () => { thermalDrawCalls += 1; },
    syncAudioButtonUI: () => {},
    applyTheme: () => {},
    syncScreenWakeLock: () => {},
    console, Math, JSON, Array, Object, String, Number, Boolean, Set, Map, Date, RegExp, Error,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "state.js"), "utf8"), sandbox, { filename: "state.js" });
  vm.runInContext(fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "live-monitor.js"), "utf8"), sandbox, { filename: "live-monitor.js" });
  const appSettings = vm.runInContext("AppSettings", sandbox);

  appSettings.load();
  assert.equal(appSettings.get("monitorViewMode"), "list");
  assert.equal(appSettings.get("monitorThermalExpanded"), false);
  assert.equal(appSettings.get("monitorDpfExpanded"), false);

  vm.runInContext('activeLiveWatchIds = ["0105", "010C", "221100"]; transportType = "demo";', sandbox);
  vm.runInContext('activeTransport = { mode: "demo", latest: { "0105": { value: 98 }, "221100": { value: 72 } }, history: {} };', sandbox);
  vm.runInContext('sessionMinMax = { "0105": { min: 85, max: 98 }, "221100": { min: 65, max: 72 } };', sandbox);

  sandbox.renderPostAssemblySkeleton();
  sandbox.updatePostAssemblyUI();

  // Default list mode renders all activeLiveWatchIds (including 0105) and hides card grid
  const tbody = elements.get("intakeLevelsTableBody");
  assert.equal(elements.get("intakeLevelsListWrap").classList.contains("hidden"), false);
  assert.equal(elements.get("intakeLevelsGrid").classList.contains("hidden"), true);
  assert.ok(tbody.innerHTML.includes("ml_row_0105"));
  assert.ok(tbody.innerHTML.includes("ml_row_010C"));
  assert.ok(tbody.innerHTML.includes("ml_row_221100"));
  assert.ok(elements.get("monitorFilterModule").innerHTML.includes("TCM"));
  assert.equal(elements.get("ml_val_0105").innerText, 98);
  assert.ok(elements.get("ml_val_0105").className.includes("text-amber-300"));
  assert.equal(elements.get("monitorVisibleCount").innerText, "3 / 3");

  // Filter by module TCM
  elements.get("monitorFilterModule").value = "TCM";
  sandbox.onMonitorFilterChange();
  assert.equal(tbody.innerHTML.includes("ml_row_0105"), false);
  assert.equal(tbody.innerHTML.includes("ml_row_221100"), true);
  assert.equal(elements.get("monitorVisibleCount").innerText, "1 / 3");

  // Reset module filter and filter by only-with-data
  elements.get("monitorFilterModule").value = "all";
  elements.get("monitorFilterOnlyData").checked = true;
  sandbox.onMonitorFilterChange();
  assert.equal(elements.get("ml_row_010C").classList.contains("hidden"), true);
  assert.equal(elements.get("ml_row_0105").classList.contains("hidden"), false);
  assert.equal(elements.get("monitorVisibleCount").innerText, "2 / 3");

  // Switch to cards view
  elements.get("monitorFilterOnlyData").checked = false;
  sandbox.onMonitorFilterChange();
  sandbox.setMonitorViewMode("cards");
  assert.equal(appSettings.get("monitorViewMode"), "cards");
  assert.equal(elements.get("intakeLevelsListWrap").classList.contains("hidden"), true);
  assert.equal(elements.get("intakeLevelsGrid").classList.contains("hidden"), false);
  assert.ok(elements.get("intakeLevelsGrid").innerHTML.includes("pa_card_010C"));

  // Collapsible sections
  assert.equal(elements.get("thermalControlBody").classList.contains("hidden"), true);
  assert.equal(elements.get("dpfMonitorBody").classList.contains("hidden"), true);
  sandbox.toggleMonitorSection("thermal");
  assert.equal(appSettings.get("monitorThermalExpanded"), true);
  assert.equal(elements.get("thermalControlBody").classList.contains("hidden"), false);
  assert.ok(thermalDrawCalls >= 1);
  sandbox.toggleMonitorSection("dpf");
  assert.equal(appSettings.get("monitorDpfExpanded"), true);
  assert.equal(elements.get("dpfMonitorBody").classList.contains("hidden"), false);
});

test("Dual auto/manual recording streams stay isolated, capture from connectStartIso, and filter by origin/mode", async () => {
  const obd = loadOBDCore();
  const trSandbox = {
    window: null,
    OBDCore: obd,
    console, Math, JSON, Array, Object, String, Number, Boolean, Set, Map, Date, RegExp, Error,
    TextEncoder, TextDecoder, setTimeout, clearTimeout, setInterval, clearInterval,
    performance: { now: () => Date.now() },
    navigator: {},
  };
  trSandbox.window = trSandbox;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "transports.js"), "utf8"), trSandbox, { filename: "transports.js" });

  const storedRecs = new Map();
  const storedChunks = new Map();
  const elements = new Map();
  const makeEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id, innerText: "", innerHTML: "", value: "", checked: false, disabled: false,
        className: "", style: {}, attributes: {},
        classList: {
          _set: new Set(),
          add(...c) { c.forEach((x) => this._set.add(x)); },
          remove(...c) { c.forEach((x) => this._set.delete(x)); },
          toggle(c, f) { if (f === undefined) { if (this._set.has(c)) this._set.delete(c); else this._set.add(c); } else if (f) this._set.add(c); else this._set.delete(c); },
          contains(c) { return this._set.has(c); },
        },
        setAttribute(k, v) { this.attributes[k] = String(v); },
      });
    }
    return elements.get(id);
  };
  ["logDot", "logLabel", "btnLog", "recLivePill", "recLiveCount", "recCountBadge", "recordingsList",
   "recFilterOrigin", "recFilterMode", "recFilterSearch", "recFilterCount",
   "btnFieldManualRecord", "btnFieldPureCan", "fieldPureCanBadge", "autoRecordLiveBadge",
   "monitorStatusBadge", "monitorFrameCount", "btnMonitorStart", "btnMonitorStop", "rawBusInspectorPanel", "rawBusTableBody"
  ].forEach(makeEl);

  const storageMock = {
    async saveRecording(rec) { storedRecs.set(rec.id, JSON.parse(JSON.stringify(rec))); return true; },
    async listRecordings() { return Array.from(storedRecs.values()).sort((a, b) => (b.startedAt || "").localeCompare(a.startedAt || "")); },
    async getRecording(id) { return storedRecs.get(id) ? JSON.parse(JSON.stringify(storedRecs.get(id))) : null; },
    async appendRawChunk(recId, entries) {
      const prev = storedChunks.get(recId) || [];
      prev.push(...JSON.parse(JSON.stringify(entries)));
      storedChunks.set(recId, prev);
      return entries.length;
    },
    async getRawChunks(recId) { return storedChunks.get(recId) || []; },
    async deleteRawChunks(recId) { storedChunks.delete(recId); return true; },
    async deleteRecording(id) { storedRecs.delete(id); storedChunks.delete(id); return true; },
    async clearAllRecordings() { storedRecs.clear(); storedChunks.clear(); return true; },
  };

  const sandbox = {
    window: null,
    document: {
      getElementById: (id) => elements.get(id) || null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    OBDCore: obd,
    OBDTransports: trSandbox.OBDTransports,
    OBDStorage: storageMock,
    escapeHtml: (s) => String(s ?? ""),
    showConnAlert: () => {},
    getResolvedCatalog: () => [{ id: "0105", signal_key: "0105" }, { id: "010C", signal_key: "010C" }],
    console, Math, JSON, Array, Object, String, Number, Boolean, Set, Map, Date, RegExp, Error, Promise, WeakMap,
    setTimeout, clearTimeout, setInterval, clearInterval,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "state.js"), "utf8"), sandbox, { filename: "state.js" });
  vm.runInContext(fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "sessions.js"), "utf8"), sandbox, { filename: "sessions.js" });

  // Simulate pre-connect handshake raw frame captured right at connectStartIso
  const connectStartIso = new Date(Date.now() - 200).toISOString();
  trSandbox.OBDTransports.rawBusBuffer.push({ iso_time: new Date(Date.now() - 100).toISOString(), cmd: "ATZ", raw: "ELM327 v2.1" });
  vm.runInContext('transportType = "demo"; vehicleInfo = { vin: "KPA2022MUSSOD2201" }; activeTransport = { mode: "demo", latest: { "0105": { value: 88 }, "010C": { value: 900 } } };', sandbox);

  await sandbox.startAutoRecording({ startedAt: connectStartIso });
  assert.equal(vm.runInContext("isAutoRecording", sandbox), true);
  assert.equal(vm.runInContext("isRecordingCsv", sandbox), false);

  // Poll 1 before manual start (only auto gets this)
  trSandbox.OBDTransports.rawBusBuffer.push({ iso_time: new Date().toISOString(), cmd: "0105", raw: "7E8 03 41 05 80" });
  sandbox.captureCsvRow();

  // Start isolated manual session while auto continues
  await sandbox.startCsvLogging();
  assert.equal(vm.runInContext("isAutoRecording", sandbox), true);
  assert.equal(vm.runInContext("isRecordingCsv", sandbox), true);
  const autoId = vm.runInContext("autoRecording.id", sandbox);
  const manualId = vm.runInContext("activeRecording.id", sandbox);
  assert.notEqual(autoId, manualId);

  // Poll 2 during manual session (manual owns this window; auto must NOT duplicate)
  vm.runInContext('activeTransport.latest["010C"].value = 2100;', sandbox);
  trSandbox.OBDTransports.rawBusBuffer.push({ iso_time: new Date().toISOString(), cmd: "010C", raw: "7E8 04 41 0C 20 D0" });
  sandbox.captureCsvRow();

  // Stop manual session; auto MUST keep running
  await sandbox.stopCsvLogging();
  assert.equal(vm.runInContext("isRecordingCsv", sandbox), false);
  assert.equal(vm.runInContext("isAutoRecording", sandbox), true);

  // Poll 3 after manual stop (only auto gets this)
  trSandbox.OBDTransports.rawBusBuffer.push({ iso_time: new Date().toISOString(), cmd: "0105", raw: "7E8 03 41 05 82" });
  sandbox.captureCsvRow();

  await sandbox.stopAutoRecording();
  assert.equal(vm.runInContext("isAutoRecording", sandbox), false);

  const savedAuto = await storageMock.getRecording(autoId);
  const savedManual = await storageMock.getRecording(manualId);
  const autoChunks = await storageMock.getRawChunks(autoId);
  const manualChunks = await storageMock.getRawChunks(manualId);

  assert.equal(savedAuto.origin, "auto");
  assert.equal(savedManual.origin, "manual");
  assert.equal(savedAuto.rows.length, 2, "auto recording must only capture rows outside manual recording");
  assert.equal(savedManual.rows.length, 1);
  assert.ok(autoChunks.some((c) => c.cmd === "ATZ"), "auto recording captures connect-phase ATZ");
  assert.equal(autoChunks.length, 3, "auto recording must not duplicate manual raw frames");
  assert.equal(autoChunks.some((c) => c.cmd === "010C"), false, "auto recording must exclude raw frames captured during manual recording");
  assert.equal(manualChunks.some((c) => c.cmd === "ATZ"), false);
  assert.equal(manualChunks.length, 1);
  assert.equal(manualChunks[0].cmd, "010C");

  // Legacy recording without origin defaults to manual in filterStoredRecordings
  const legacyRec = { id: "rec_legacy_1", startedAt: "2026-01-01T00:00:00.000Z", transport: "ble", vin: "OLDVIN123", rows: [] };
  await storageMock.saveRecording(legacyRec);
  const all = await storageMock.listRecordings();
  assert.equal(sandbox.filterStoredRecordings(all, { origin: "all" }).length, 3);
  assert.equal(sandbox.filterStoredRecordings(all, { origin: "auto" }).length, 1);
  assert.equal(sandbox.filterStoredRecordings(all, { origin: "manual" }).length, 2);
  assert.equal(sandbox.filterStoredRecordings(all, { origin: "manual", search: "KPA2022" }).length, 1);
});

test("DemoTransport and WebBluetoothTransport support passive unfiltered CAN monitoring", async () => {
  const obd = loadOBDCore();
  const trSandbox = {
    window: null,
    OBDCore: obd,
    console, Math, JSON, Array, Object, String, Number, Boolean, Set, Map, Date, RegExp, Error,
    TextEncoder, TextDecoder, setTimeout, clearTimeout, setInterval, clearInterval,
    performance: { now: () => Date.now() },
    navigator: {},
  };
  trSandbox.window = trSandbox;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "transports.js"), "utf8"), trSandbox, { filename: "transports.js" });

  // Base DirectELMEngine & Capacitor transports report unsupported
  const base = new trSandbox.OBDTransports.DirectELMEngine();
  assert.equal(base.supportsPassiveBusMonitor(), false);
  const capTcp = new trSandbox.OBDTransports.CapacitorTcpTransport();
  assert.equal(capTcp.supportsPassiveBusMonitor(), false);

  // DemoTransport emits passive CAN frames unfiltered
  trSandbox.OBDTransports.rawBusBuffer.clear();
  const demo = new trSandbox.OBDTransports.DemoTransport("generic_obd2");
  await demo.connect();
  assert.equal(demo.supportsPassiveBusMonitor(), true);
  const demoFrames = [];
  const startDemo = await demo.startBusMonitor({
    filterIds: [],
    onFrame: (fr) => demoFrames.push(fr),
  });
  assert.equal(startDemo.ok, true);
  await new Promise((r) => setTimeout(r, 150));
  await demo.stopBusMonitor();
  assert.ok(demoFrames.length >= 2, "DemoTransport should emit passive CAN frames");
  assert.equal(demo.getBusMonitorStatus().active, false);

  // WebBluetoothTransport captures ATMA lines over BLE notifications
  trSandbox.OBDTransports.rawBusBuffer.clear();
  const ble = new trSandbox.OBDTransports.WebBluetoothTransport();
  const written = [];
  let notifyCb = null;
  ble.mode = "ble";
  ble.device = { gatt: { connected: true, disconnect() {} } };
  ble.writeChar = {
    properties: { writeWithoutResponse: true },
    async writeValueWithoutResponse(buf) {
      const text = new TextDecoder().decode(buf);
      written.push(text.trim());
      if (!text.startsWith("ATMA") && !text.startsWith("STM") && ble._rxResolver) {
        const res = ble._rxResolver;
        ble._rxResolver = null;
        res("OK");
      }
    },
  };
  ble._onBleData = null;
  // Simulate characteristicvaluechanged listener wiring
  ble.notifyChar = {
    addEventListener(ev, fn) { if (ev === "characteristicvaluechanged") notifyCb = fn; },
  };
  ble._attachNotifyListener();
  assert.equal(ble.supportsPassiveBusMonitor(), true);
  const bleFrames = [];
  const startBle = await ble.startBusMonitor({ filterIds: [], onFrame: (fr) => bleFrames.push(fr) });
  assert.equal(startBle.ok, true);
  assert.ok(written.includes("ATAR"));
  assert.ok(written.includes("ATMA"));
  notifyCb({ target: { value: new TextEncoder().encode("0CF 80 12 34 00\r180 00 01 02 03\r") } });
  assert.equal(bleFrames.length, 2);
  assert.equal(bleFrames[0].can_id, "0CF");
  assert.equal(bleFrames[1].can_id, "180");
  await ble.stopBusMonitor();
  assert.equal(ble.getBusMonitorStatus().active, false);
});

test("togglePureCanCaptureUI records unfiltered CAN frames into isolated manual session and verifies Monitor/Config/Filter UI hooks", async () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, "docs", "app.html"), "utf8");
  for (const requiredId of [
    "fieldRecordingCard", "btnFieldManualRecord", "btnFieldPureCan", "fieldPureCanBadge",
    "autoRecordLiveBadge", "recFilterOrigin_all", "recFilterOrigin_manual", "recFilterOrigin_auto",
    "recFilterMode", "recFilterSearch", "recFilterCount",
  ]) {
    assert.ok(html.includes(`id="${requiredId}"`), `index.html missing #${requiredId}`);
  }

  const { sandbox, getState } = loadAppRuntimeSandbox({
    Capacitor: { isNativePlatform: () => false, Plugins: {} },
  });
  const storedRecs = new Map();
  const storedChunks = new Map();
  sandbox.OBDStorage = {
    async saveRecording(rec) { storedRecs.set(rec.id, JSON.parse(JSON.stringify(rec))); return true; },
    async listRecordings() { return Array.from(storedRecs.values()); },
    async getRecording(id) { return storedRecs.get(id) ? JSON.parse(JSON.stringify(storedRecs.get(id))) : null; },
    async appendRawChunk(recId, entries) {
      const prev = storedChunks.get(recId) || [];
      prev.push(...JSON.parse(JSON.stringify(entries)));
      storedChunks.set(recId, prev);
      return entries.length;
    },
    async getRawChunks(recId) { return storedChunks.get(recId) || []; },
  };
  sandbox.showConnAlert = () => {};
  getState().AppSettings.load();
  getState().AppSettings.set("autoRecordOnConnect", true);

  try {
    await sandbox.connectMode("demo");
    // Auto general recording started on connect
    assert.equal(vm.runInContext("isAutoRecording", sandbox), true);
    assert.equal(vm.runInContext("isRecordingCsv", sandbox), false);

    const res = await sandbox.togglePureCanCaptureUI();
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(vm.runInContext("isPureCanCapture", sandbox), true);
    assert.equal(vm.runInContext("isRecordingCsv", sandbox), true);
    const manualId = vm.runInContext("activeRecording.id", sandbox);
    assert.equal(vm.runInContext("activeRecording.captureMode", sandbox), "can_raw");

    await new Promise((r) => setTimeout(r, 150));
    await sandbox.togglePureCanCaptureUI();
    assert.equal(vm.runInContext("isPureCanCapture", sandbox), false);
    assert.equal(vm.runInContext("isRecordingCsv", sandbox), false);
    assert.equal(vm.runInContext("isAutoRecording", sandbox), true);

    const manualRec = await sandbox.OBDStorage.getRecording(manualId);
    const manualChunks = await sandbox.OBDStorage.getRawChunks(manualId);
    assert.equal(manualRec.origin, "manual");
    assert.equal(manualRec.captureMode, "can_raw");
    assert.ok(manualChunks.some((e) => e.cmd === "MONITOR"), "Pure CAN capture should persist MONITOR frames to raw_chunks");
  } finally {
    await sandbox.disconnectOBD(true);
    sandbox.stopPolling();
  }
  assert.equal(vm.runInContext("isAutoRecording", sandbox), false);
});

test("disconnectOBD flushes active manual raw_chunks without closing manual session and finalizes autoRecording (S1)", async () => {
  const { sandbox, getState } = loadAppRuntimeSandbox({
    Capacitor: { isNativePlatform: () => false, Plugins: {} },
  });
  const storedRecs = new Map();
  const storedChunks = new Map();
  sandbox.OBDStorage = {
    async saveRecording(rec) { storedRecs.set(rec.id, JSON.parse(JSON.stringify(rec))); return true; },
    async listRecordings() { return Array.from(storedRecs.values()); },
    async getRecording(id) { return storedRecs.get(id) ? JSON.parse(JSON.stringify(storedRecs.get(id))) : null; },
    async appendRawChunk(recId, entries) {
      const prev = storedChunks.get(recId) || [];
      prev.push(...JSON.parse(JSON.stringify(entries)));
      storedChunks.set(recId, prev);
      return entries.length;
    },
    async getRawChunks(recId) { return storedChunks.get(recId) || []; },
  };
  getState().AppSettings.load();
  getState().AppSettings.set("autoRecordOnConnect", true);

  await sandbox.connectMode("demo");
  const autoId = vm.runInContext("autoRecording.id", sandbox);
  await sandbox.startCsvLogging();
  const manualId = vm.runInContext("activeRecording.id", sandbox);
  sandbox.OBDTransports.rawBusBuffer.push({ iso_time: new Date().toISOString(), cmd: "22F190", raw: "7E8 03 62 F1 90" });
  sandbox.captureCsvRow();

  await sandbox.disconnectOBD(true);
  sandbox.stopPolling();

  assert.equal(vm.runInContext("isAutoRecording", sandbox), false);
  assert.equal(vm.runInContext("isRecordingCsv", sandbox), true);
  const savedAuto = await sandbox.OBDStorage.getRecording(autoId);
  assert.ok(savedAuto.endedAt);
  const manualChunks = await sandbox.OBDStorage.getRawChunks(manualId);
  assert.ok(manualChunks.some((e) => e.cmd === "22F190"));
  await sandbox.stopCsvLogging();
});

test("manualRecording skips pre-start rawBusBuffer entries pushed in the same millisecond (S2)", async () => {
  const { sandbox, getState } = loadAppRuntimeSandbox({
    Capacitor: { isNativePlatform: () => false, Plugins: {} },
  });
  const storedRecs = new Map();
  const storedChunks = new Map();
  sandbox.OBDStorage = {
    async saveRecording(rec) { storedRecs.set(rec.id, JSON.parse(JSON.stringify(rec))); return true; },
    async listRecordings() { return Array.from(storedRecs.values()); },
    async getRecording(id) { return storedRecs.get(id) ? JSON.parse(JSON.stringify(storedRecs.get(id))) : null; },
    async appendRawChunk(recId, entries) {
      const prev = storedChunks.get(recId) || [];
      prev.push(...JSON.parse(JSON.stringify(entries)));
      storedChunks.set(recId, prev);
      return entries.length;
    },
    async getRawChunks(recId) { return storedChunks.get(recId) || []; },
  };
  getState().AppSettings.load();
  await sandbox.connectMode("demo");

  sandbox.OBDTransports.rawBusBuffer.push({ iso_time: new Date().toISOString(), cmd: "PRE_MANUAL_SAME_MS", raw: "7E8 03 41 05 60" });
  await sandbox.startCsvLogging();
  const manualId = vm.runInContext("activeRecording.id", sandbox);
  sandbox.OBDTransports.rawBusBuffer.push({ iso_time: new Date().toISOString(), cmd: "IN_MANUAL", raw: "7E8 03 41 05 65" });
  await sandbox.stopCsvLogging();
  await sandbox.disconnectOBD(true);
  sandbox.stopPolling();

  const manualChunks = await sandbox.OBDStorage.getRawChunks(manualId);
  assert.equal(manualChunks.some((e) => e.cmd === "PRE_MANUAL_SAME_MS"), false);
  assert.ok(manualChunks.some((e) => e.cmd === "IN_MANUAL"));
});

test("toggleLogging stops manual recording even when pure CAN was started over an active manual session (S3)", async () => {
  const { sandbox, getState } = loadAppRuntimeSandbox({
    Capacitor: { isNativePlatform: () => false, Plugins: {} },
  });
  getState().AppSettings.load();
  await sandbox.connectMode("demo");

  await sandbox.startCsvLogging();
  sandbox.captureCsvRow();
  const res = await sandbox.togglePureCanCaptureUI();
  assert.equal(res.ok, true);
  assert.equal(vm.runInContext("isPureCanCapture", sandbox), true);
  assert.equal(vm.runInContext("isRecordingCsv", sandbox), true);
  assert.equal(vm.runInContext("activeRecording.captureMode", sandbox), "mixed");

  await sandbox.toggleLogging();
  assert.equal(vm.runInContext("isPureCanCapture", sandbox), false);
  assert.equal(vm.runInContext("isRecordingCsv", sandbox), false);

  await sandbox.disconnectOBD(true);
  sandbox.stopPolling();
});

test("WebBluetoothTransport clears _monitoring on gattserverdisconnected (S3)", async () => {
  let gattDiscCb = null;
  let bleRef = null;
  const mockDevice = {
    gatt: {
      async connect() {
        return {
          async getPrimaryService() {
            return {
              async getCharacteristics() {
                return [{
                  uuid: "0000ffe1-0000-1000-8000-00805f9b34fb",
                  properties: { notify: true, writeWithoutResponse: true },
                  async startNotifications() {},
                  addEventListener() {},
                  async writeValueWithoutResponse(buf) {
                    const txt = new TextDecoder().decode(buf);
                    if (!txt.startsWith("ATMA") && bleRef?._rxResolver) {
                      const r = bleRef._rxResolver;
                      bleRef._rxResolver = null;
                      r("ELM327 v2.1");
                    }
                  },
                }];
              },
            };
          },
        };
      },
      disconnect() {},
    },
    addEventListener(ev, fn) { if (ev === "gattserverdisconnected") gattDiscCb = fn; },
  };
  const sandbox = loadTransportsSandbox({
    navigator: { bluetooth: { async requestDevice() { return mockDevice; } } },
  });
  const ble = new sandbox.OBDTransports.WebBluetoothTransport();
  bleRef = ble;
  const conn = await ble.connect();
  assert.equal(conn.ok, true);
  await ble.startBusMonitor({ filterIds: [] });
  assert.equal(ble.getBusMonitorStatus().active, true);

  gattDiscCb();
  assert.equal(ble.mode, "disconnected");
  assert.equal(ble.getBusMonitorStatus().active, false);
});

test("Frontend/Backend separation: cloudMode, static host API prefix, ReplayTransport delegation, and app.html entrypoint (S1, S2)", async () => {
  const appHtmlPath = path.join(ROOT_DIR, "docs", "app.html");
  assert.equal(fs.existsSync(appHtmlPath), true, "docs/app.html must exist");
  const appHtml = fs.readFileSync(appHtmlPath, "utf8");
  for (const id of ["setCloudMode", "setCloudUrl", "setBridgeUrl", "fieldRecordingCard"]) {
    assert.ok(appHtml.includes(`id="${id}"`), `app.html missing #${id}`);
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "docs", "manifest.json"), "utf8"));
  assert.equal(manifest.start_url, "./app.html");

  const { sandbox, getState } = loadAppRuntimeSandbox({
    Capacitor: { isNativePlatform: () => false, Plugins: {} },
  });
  getState().AppSettings.load();

  // Default cloudUrl points to configurable cloud backend
  getState().AppSettings.set("cloudUrl", "https://api.obd2.cognifycl.online");
  getState().AppSettings.set("bridgeUrl", "http://127.0.0.1:8080");

  // 1) Local Python server preserves same-origin "" in auto mode
  sandbox.location = { protocol: "http:", hostname: "127.0.0.1", origin: "http://127.0.0.1:8080" };
  getState().AppSettings.set("cloudMode", "auto");
  assert.equal(sandbox.getApiPrefix(), "");

  // 2) Static Cloudflare Pages host resolves to configured cloudUrl in auto mode
  sandbox.location = { protocol: "https:", hostname: "obd2-studio.pages.dev", origin: "https://obd2-studio.pages.dev" };
  assert.equal(sandbox.getApiPrefix(), "https://api.obd2.cognifycl.online");

  // 3) Custom domain with frontendMode="split" or distinct cloudUrl resolves to cloudUrl
  sandbox.location = { protocol: "https:", hostname: "obd2.cognifycl.online", origin: "https://obd2.cognifycl.online" };
  assert.equal(sandbox.getApiPrefix(), "https://api.obd2.cognifycl.online");

  // 4) Same-origin cloudUrl on custom domain stays "" when not split
  vm.runInContext('appMetaState.frontendMode = "auto";', sandbox);
  getState().AppSettings.set("cloudUrl", "https://obd2.cognifycl.online");
  assert.equal(sandbox.getApiPrefix(), "");

  // 5) Explicit cloud mode overrides localhost same-origin
  sandbox.location = { protocol: "http:", hostname: "127.0.0.1", origin: "http://127.0.0.1:8080" };
  getState().AppSettings.set("cloudUrl", "https://api.obd2.cognifycl.online");
  getState().AppSettings.set("cloudMode", "cloud");
  assert.equal(sandbox.getApiPrefix(), "https://api.obd2.cognifycl.online");

  // 6) Explicit bridge mode uses local bridgeUrl even from static host
  sandbox.location = { protocol: "https:", hostname: "obd2-studio.pages.dev", origin: "https://obd2-studio.pages.dev" };
  getState().AppSettings.set("cloudMode", "bridge");
  assert.equal(sandbox.getApiPrefix(), "http://127.0.0.1:8080");

  // 7) Offline mode disables backend sync
  getState().AppSettings.set("cloudMode", "offline");
  assert.equal(sandbox.isBackendSyncEnabled(), false);

  // 8) ReplayTransport delegates to getApiPrefix when baseUrl is empty, or uses explicit prefix
  getState().AppSettings.set("cloudMode", "cloud");
  const trSb = loadTransportsSandbox({ getApiPrefix: () => sandbox.getApiPrefix() });
  const replayEmpty = new trSb.OBDTransports.ReplayTransport("");
  assert.equal(replayEmpty._getApiPrefix(), "https://api.obd2.cognifycl.online");
  const replayExplicit = new sandbox.OBDTransports.ReplayTransport(sandbox.getApiPrefix());
  assert.equal(replayExplicit._getApiPrefix(), "https://api.obd2.cognifycl.online");
});

test("Landing page, interactive guide, Cloudflare headers, and SW cache entries exist (S3, S4, S5)", () => {
  const indexHtml = fs.readFileSync(path.join(ROOT_DIR, "docs", "index.html"), "utf8");
  assert.ok(indexHtml.includes("./app.html"), "Landing should link to ./app.html");
  assert.ok(indexHtml.includes("./guide.html"), "Landing should link to ./guide.html");
  assert.ok(indexHtml.includes("Open Source"), "Landing should present project as open source");
  assert.ok(indexHtml.includes('id="historia"'), "Landing should include story section");

  const guideHtml = fs.readFileSync(path.join(ROOT_DIR, "docs", "guide.html"), "utf8");
  assert.ok(guideHtml.includes("./app.html"), "Guide should link to ./app.html");
  assert.ok(guideHtml.includes("./index.html"), "Guide should link back to ./index.html");
  assert.ok(guideHtml.includes('id="arquitectura-backend"'), "Guide should document backend configuration");

  const headers = fs.readFileSync(path.join(ROOT_DIR, "docs", "_headers"), "utf8");
  assert.ok(headers.includes("/app-meta.json"));

  const sw = fs.readFileSync(path.join(ROOT_DIR, "docs", "sw.js"), "utf8");
  assert.ok(sw.includes('"./app.html"'));
  assert.ok(sw.includes('"./guide.html"'));
  assert.equal(fs.existsSync(path.join(ROOT_DIR, "GUIDE.md")), true);
});

test("HTML pages and SW bundle Tailwind locally for full offline APK support", () => {
  const tailwindPath = path.join(ROOT_DIR, "docs", "js", "vendor", "tailwindcss.min.js");
  assert.equal(fs.existsSync(tailwindPath), true, "Vendored tailwindcss.min.js must exist");
  assert.ok(fs.statSync(tailwindPath).size > 100000, "Vendored tailwindcss.min.js must be non-empty");

  for (const page of ["index.html", "app.html", "guide.html"]) {
    const html = fs.readFileSync(path.join(ROOT_DIR, "docs", page), "utf8");
    assert.ok(
      html.includes('src="./js/vendor/tailwindcss.min.js"'),
      `${page} must load vendored ./js/vendor/tailwindcss.min.js`
    );
    assert.equal(
      /<script[^>]+src=["']https?:\/\//i.test(html),
      false,
      `${page} must not load external script libraries`
    );
    assert.equal(
      /<link[^>]+rel=["']stylesheet["'][^>]+href=["']https?:\/\//i.test(html),
      false,
      `${page} must not load external stylesheets`
    );
  }

  const sw = fs.readFileSync(path.join(ROOT_DIR, "docs", "sw.js"), "utf8");
  const localBlock = sw.slice(sw.indexOf("const LOCAL_ASSETS"), sw.indexOf("const OPTIONAL_ASSETS"));
  assert.ok(
    localBlock.includes('"./js/vendor/tailwindcss.min.js"'),
    "sw.js LOCAL_ASSETS must precache ./js/vendor/tailwindcss.min.js"
  );
  assert.equal(
    sw.includes("gstatic.com"),
    false,
    "sw.js must not reference external gstatic Tailwind CDN"
  );
});

function loadOBDCoreWithFetch(fetchImpl) {
  const code = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "obd-core.js"), "utf8");
  const storageMap = new Map();
  const sandbox = {
    window: null,
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
    },
    fetch: fetchImpl,
    AbortController,
    console,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Map,
    Set,
    RegExp,
    Error,
    Promise,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox.OBDCore;
}

test("ProfileStore.init times out stalled backend requests and falls back to local catalog.json", async () => {
  const seenUrls = [];
  const abortedUrls = [];
  const obd = loadOBDCoreWithFetch((url, opts = {}) => {
    const s = String(url);
    seenUrls.push(s);
    if (s.includes("/api/vehicles")) {
      return new Promise((_, reject) => {
        const onAbort = () => {
          abortedUrls.push(s);
          reject(new Error("aborted"));
        };
        if (opts.signal?.aborted) return onAbort();
        opts.signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    if (s === "./profiles/catalog.json") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          active_vehicle_slug: "generic_obd2",
          vehicles: { generic_obd2: { slug: "generic_obd2", label: "Generic OBD-II" } },
        }),
      });
    }
    return Promise.reject(new Error(`Unexpected fetch: ${url}`));
  });

  const startedAt = Date.now();
  await obd.ProfileStore.init("https://offline.example.test", 40);
  const elapsedMs = Date.now() - startedAt;

  assert.equal(obd.ProfileStore.backendAvailable, false);
  assert.equal(obd.ProfileStore.activeSlug, "generic_obd2");
  assert.deepEqual(abortedUrls, ["https://offline.example.test/api/vehicles"]);
  assert.ok(seenUrls.includes("./profiles/catalog.json"));
  assert.ok(elapsedMs >= 30 && elapsedMs < 1000, `Expected timeout around 40ms, got ${elapsedMs}ms`);
});

test("ProfileStore.init times out stalled per-vehicle detail requests and falls back to local catalog.json", async () => {
  const abortedUrls = [];
  const obd = loadOBDCoreWithFetch((url, opts = {}) => {
    const s = String(url);
    if (s === "https://offline.example.test/api/vehicles") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          active_slug: "demo_car",
          vehicles: [{ slug: "demo_car" }],
        }),
      });
    }
    if (s === "https://offline.example.test/api/vehicles/demo_car") {
      return new Promise((_, reject) => {
        const onAbort = () => {
          abortedUrls.push(s);
          reject(new Error("aborted"));
        };
        if (opts.signal?.aborted) return onAbort();
        opts.signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    if (s === "./profiles/catalog.json") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          active_vehicle_slug: "generic_obd2",
          vehicles: { generic_obd2: { slug: "generic_obd2", label: "Generic OBD-II" } },
        }),
      });
    }
    return Promise.reject(new Error(`Unexpected fetch: ${url}`));
  });

  const startedAt = Date.now();
  await obd.ProfileStore.init("https://offline.example.test", 40);
  const elapsedMs = Date.now() - startedAt;

  assert.equal(obd.ProfileStore.backendAvailable, false);
  assert.equal(obd.ProfileStore.activeSlug, "generic_obd2");
  assert.deepEqual(abortedUrls, ["https://offline.example.test/api/vehicles/demo_car"]);
  assert.ok(elapsedMs >= 30 && elapsedMs < 1000, `Expected timeout around 40ms, got ${elapsedMs}ms`);
});

test("Connection modal redesign: no input autofocus, single scroll area, ordered saved/BT lists, and tab footer state", async () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, "docs", "app.html"), "utf8");
  const dialogsJs = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "dialogs.js"), "utf8");
  const css = fs.readFileSync(path.join(ROOT_DIR, "docs", "css", "app.css"), "utf8");

  // Modal markup invariants
  assert.ok(html.includes('id="connectionModal" data-no-autofocus-input="true"'), "connectionModal must opt out of automatic input focus");
  assert.ok(html.includes('id="connModalSheet"'), "connectionModal must use #connModalSheet");
  assert.ok(html.includes('id="connModalBody"'), "connectionModal must use a single scroll container #connModalBody");
  assert.ok(dialogsJs.includes("noAutofocusInput"), "dialogs.js must honor data-no-autofocus-input");
  assert.ok(css.includes("#connModalSheet") && css.includes("92dvh"), "app.css must size #connModalSheet using dvh");

  // No tiny nested max-height list clamps that only fit ~2 items
  assert.ok(!html.includes('id="savedConnectionsList" class="flex flex-wrap gap-1.5 max-h-24'), "savedConnectionsList must not be clamped to max-h-24 chips");
  assert.ok(!html.includes('id="nativeBtDeviceList" class="space-y-1.5 max-h-44'), "nativeBtDeviceList must not be clamped to max-h-44");

  // No Tailwind hidden+flex clash on toggled elements in the connection modal
  const connSliceStart = html.indexOf('id="connectionModal"');
  const connSliceEnd = html.indexOf('id="vehicleProfileModal"');
  const connMarkup = html.slice(connSliceStart, connSliceEnd);
  for (const tag of ["saveConnForm", "saveConnToggleWrap"]) {
    const m = connMarkup.match(new RegExp(`id="${tag}"[^>]*class="([^"]*)"`));
    assert.ok(m, `Missing #${tag}`);
    assert.ok(!/\bflex\b/.test(m[1]), `#${tag} must not combine hidden and flex on the same element: ${m[1]}`);
  }
  for (const id of [
    "tabBtn_saved", "tabBtn_ble", "tabBtn_wifi", "tabBtn_serial", "tabBtn_demo",
    "connPanel_saved", "connPanel_ble", "connPanel_wifi", "connPanel_serial", "connPanel_demo",
    "savedConnectionsList", "savedConnTabCount", "nativeBtDeviceList", "btnConnBleLabel",
    "inpSaveConnName", "inpIp", "inpPort", "inpBaud", "btnConnBle", "btnConnWifi", "btnConnSerial", "btnDemo",
  ]) {
    assert.ok(connMarkup.includes(`id="${id}"`), `connectionModal missing #${id}`);
  }

  // Runtime behavior: tabs, footer switching, ordered saved list, BT selection label
  const { sandbox } = loadAppRuntimeSandbox({
    Capacitor: { isNativePlatform: () => true, Plugins: { ElmTcp: {}, ElmBluetooth: {} } },
  });
  const localEls = new Map();
  const makeMockEl = (id) => {
    const cls = new Set();
    const attrs = {};
    const node = {
      id,
      innerText: "",
      innerHTML: "",
      value: "",
      scrollTop: 0,
      className: "",
      classList: {
        add: (...c) => c.forEach((x) => cls.add(x)),
        remove: (...c) => c.forEach((x) => cls.delete(x)),
        toggle: (c, force) => {
          if (force === undefined) cls.has(c) ? cls.delete(c) : cls.add(c);
          else if (force) cls.add(c);
          else cls.delete(c);
        },
        contains: (c) => cls.has(c),
      },
      setAttribute: (k, v) => { attrs[k] = String(v); },
      getAttribute: (k) => attrs[k] ?? null,
      removeAttribute: (k) => { delete attrs[k]; },
      querySelectorAll: () => [],
      focus: () => {},
    };
    localEls.set(id, node);
    return node;
  };
  [
    "connectionModal", "connModalBody", "saveConnForm", "saveConnToggleWrap",
    "btnToggleSaveConn", "inpSaveConnName", "savedConnectionsList", "savedConnTabCount",
    "nativeBtDeviceList", "btnConnBleLabel", "connModalStatusTag", "connModalDisconnectSection",
    "tabBtn_saved", "tabBtn_ble", "tabBtn_wifi", "tabBtn_serial", "tabBtn_demo",
    "connPanel_saved", "connPanel_ble", "connPanel_wifi", "connPanel_serial", "connPanel_demo",
  ].forEach(makeMockEl);
  sandbox.document.body = makeMockEl("body");
  sandbox.document.getElementById = (id) => localEls.get(id) || null;
  sandbox.escapeHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  sandbox.checkLocalBridgeAvailability = () => {};
  sandbox.loadSavedConnections = () => {};
  const el = (id) => localEls.get(id);

  // Set up footer mock nodes queried by querySelectorAll('[data-conn-footer]')
  const footerEls = ["saved", "ble", "wifi", "serial", "demo"].map((t) => {
    const cls = new Set(t === "saved" ? [] : ["hidden"]);
    return {
      tab: t,
      getAttribute: (k) => (k === "data-conn-footer" ? t : null),
      classList: {
        toggle: (c, force) => {
          if (force === undefined) cls.has(c) ? cls.delete(c) : cls.add(c);
          else if (force) cls.add(c);
          else cls.delete(c);
        },
        contains: (c) => cls.has(c),
      },
    };
  });
  el("connectionModal").querySelectorAll = (sel) => (sel === "[data-conn-footer]" ? footerEls : []);

  // Verify saved connections rendering & count badge
  vm.runInContext(`savedConnections = [
    { id: 1, name: "Taller Wi-Fi <test>", transport: "wifi_tcp", host: "192.168.0.10", port: 35000, vehicle_slug: "swift" },
    { id: 2, name: "vLinker BT", transport: "webbluetooth", device_filter: "V-LINK" },
    { id: 3, name: "Cable USB", transport: "webserial", baud_rate: 115200 },
  ];`, sandbox);
  sandbox.renderSavedConnections();
  assert.equal(el("savedConnTabCount").innerText, "3");
  const savedHtml = el("savedConnectionsList").innerHTML;
  assert.ok(savedHtml.includes("192.168.0.10:35000"));
  assert.ok(savedHtml.includes("Filtro: V-LINK"));
  assert.ok(savedHtml.includes("115200 baud"));
  assert.ok(savedHtml.includes("Taller Wi-Fi &lt;test&gt;"));
  assert.ok(savedHtml.includes("min-h-[54px]"));

  // openConnectModal defaults to 'saved' when disconnected with saved connections
  sandbox.openConnectModal();
  assert.equal(el("tabBtn_saved").getAttribute("aria-selected"), "true");
  assert.equal(el("connPanel_saved").classList.contains("hidden"), false);
  assert.equal(el("connPanel_wifi").classList.contains("hidden"), true);
  assert.equal(el("saveConnToggleWrap").classList.contains("hidden"), true);
  assert.equal(footerEls.find((f) => f.tab === "saved").classList.contains("hidden"), false);
  assert.equal(footerEls.find((f) => f.tab === "wifi").classList.contains("hidden"), true);

  // Explicit tab switch updates aria-selected, footer, save toggle, and collapses save form
  el("connModalBody").scrollTop = 180;
  sandbox.toggleSaveConnForm(true);
  sandbox.switchConnTab("ble");
  assert.equal(el("tabBtn_ble").getAttribute("aria-selected"), "true");
  assert.equal(el("tabBtn_saved").getAttribute("aria-selected"), "false");
  assert.equal(el("connPanel_ble").classList.contains("hidden"), false);
  assert.equal(el("saveConnToggleWrap").classList.contains("hidden"), false);
  assert.equal(footerEls.find((f) => f.tab === "ble").classList.contains("hidden"), false);
  assert.equal(el("connModalBody").scrollTop, 0);

  // Switching back to saved collapses save form
  sandbox.switchConnTab("saved");
  assert.equal(el("saveConnForm").classList.contains("hidden"), true);

  // BT device selection updates button label and aria-pressed
  vm.runInContext(`lastNativeBtDevices = [
    { address: "AA:BB:CC:11:22:33", name: "WiCAN-OBD", type: "ble", bonded: true, rssi: -62 },
    { address: "DD:EE:FF:44:55:66", name: "ELM327 Classic", type: "classic", bonded: true },
  ];`, sandbox);
  sandbox.selectNativeBtDevice("AA:BB:CC:11:22:33");
  assert.equal(el("btnConnBleLabel").innerText, "Conectar a WiCAN-OBD");
  assert.ok(el("nativeBtDeviceList").innerHTML.includes('aria-pressed="true"'));
  assert.ok(el("nativeBtDeviceList").innerHTML.includes("-62 dBm"));

  // Explicit openConnectModal("wifi") honors requested tab
  sandbox.openConnectModal("wifi");
  assert.equal(el("tabBtn_wifi").getAttribute("aria-selected"), "true");
  assert.equal(el("connPanel_wifi").classList.contains("hidden"), false);
});

test("CapacitorBluetoothTransport.connect aborts initELM and returns ok:false when ATZ disconnects", async () => {
  const obdCore = loadOBDCore();
  const code = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "transports.js"), "utf8");
  const calls = [];
  const logs = [];
  const mockElmBluetooth = {
    async connect(opts) {
      calls.push(["connect", opts.address]);
      return { ok: true, mode: "ble", address: opts.address, name: "WiC_TEST" };
    },
    async sendCommand(opts) {
      calls.push(["sendCommand", opts.cmd]);
      throw new Error("Error de comunicación Bluetooth: No se pudo escribir característica BLE");
    },
    async disconnect() {
      calls.push(["disconnect"]);
      return { ok: true };
    },
  };

  const sandbox = {
    window: null,
    OBDCore: obdCore,
    OBDAppLogger: {
      log: (level, scope, event, message) => logs.push({ level, scope, event, message }),
      debug: (scope, event, message) => logs.push({ level: "debug", scope, event, message }),
      info: (scope, event, message) => logs.push({ level: "info", scope, event, message }),
      warn: (scope, event, message) => logs.push({ level: "warn", scope, event, message }),
      error: (scope, event, message) => logs.push({ level: "error", scope, event, message }),
      logOnce: (_k, level, scope, event, message) => logs.push({ level, scope, event, message }),
    },
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: { ElmBluetooth: mockElmBluetooth },
    },
    performance: { now: () => Date.now() },
    console,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Map,
    Set,
    RegExp,
    Error,
    Promise,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox);

  const bt = new sandbox.OBDTransports.CapacitorBluetoothTransport();
  const res = await bt.connect({ address: "7E:1E:1E:28:4A:89", transport: "ble" });
  assert.equal(res.ok, false);
  assert.equal(bt.mode, "disconnected");
  assert.deepEqual(
    calls.filter((c) => c[0] === "sendCommand").map((c) => c[1]),
    ["ATZ"],
    "initELM must stop immediately after ATZ disconnects instead of sending ATE0..0100"
  );
  assert.ok(calls.some((c) => c[0] === "disconnect"), "connect must disconnect plugin on failed initELM");
  assert.ok(!logs.some((l) => l.event === "elm_init_complete"), "must not log elm_init_complete on dead link");
  assert.ok(!logs.some((l) => l.event === "capacitor_bt_connected"), "must not log capacitor_bt_connected on dead link");
});

test("flushStandaloneAppLogsToCloud and syncAllPendingToCloud upload unsynced logs and recordings without duplicates", async () => {
  const code = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "sessions.js"), "utf8");
  const store = new Map();
  const requests = [];
  let failAppLogs = true;

  const recordings = [
    {
      id: "rec_active",
      origin: "manual",
      startedAt: "2026-12-23T01:00:00.000Z",
      rows: [{ Timestamp: "2026-12-23T01:00:01.000Z", "010C": 800 }],
      rawRows: [{ command: "010C", raw_response: "7E8 04 41 0C 0C 80" }],
      appLogs: [],
    },
    {
      id: "rec_synced",
      origin: "manual",
      startedAt: "2026-12-23T00:10:00.000Z",
      rows: [{ Timestamp: "2026-12-23T00:10:01.000Z", "010C": 750 }],
      rawRows: [{ command: "010C", raw_response: "7E8 04 41 0C 0B B8" }],
      appLogs: [{ id: "a1", level: "info", scope: "bt", event: "ok", message: "ok" }],
      cloudSessionId: 10,
      cloudSyncedRawCount: 1,
      cloudSyncedRowCount: 1,
      cloudSyncedAppLogCount: 1,
    },
    {
      id: "rec_pending",
      origin: "manual",
      captureMode: "obd_poll",
      transport: "ble",
      startedAt: "2026-12-23T01:05:00.000Z",
      endedAt: "2026-12-23T01:06:00.000Z",
      vin: "TESTVIN123",
      rows: [{ Timestamp: "2026-12-23T01:05:02.000Z", "010C": 900, _event: "reconnect_ok" }],
      rawRows: [{ command: "010C", raw_response: "7E8 04 41 0C 0E 10" }],
      appLogs: [{ id: "p1", level: "warn", scope: "ble", event: "ack_timeout", message: "timeout" }],
    },
  ];
  const recMap = new Map(recordings.map((r) => [r.id, r]));

  const appLogItems = [
    { id: "js_1", level: "info", layer: "js", scope: "app", event: "init", message: "hi" },
    { id: "android_2", level: "error", layer: "android", scope: "ble", event: "ble_write_ack_timeout", message: "ack" },
  ];

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Map,
    Set,
    RegExp,
    Error,
    Promise,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    navigator: { onLine: true },
    document: { getElementById: () => null },
    localStorage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
    },
    AppSettings: { get: (k) => (k === "autoCloudSync" ? true : 60), set: () => {} },
    OBDCore: {
      ProfileStore: { getActiveVehicleSlug: () => "generic_obd2", backendAvailable: false },
      SENSOR_CATALOG: [{ id: "010C", unit: "rpm" }],
    },
    OBDTransports: {
      rawBusBuffer: { list: () => [] },
    },
    OBDAppLogger: {
      list: () => appLogItems.slice(),
      warn: () => {},
      info: () => {},
      error: () => {},
      debug: () => {},
    },
    OBDStorage: {
      listRecordings: async () => Array.from(recMap.values()),
      getRecording: async (id) => recMap.get(id) || null,
      getRawChunks: async () => [],
      saveRecording: async (rec) => { recMap.set(rec.id, rec); },
    },
    activeRecording: { id: "rec_active" },
    autoRecording: null,
    vehicleInfo: { vin: "TESTVIN123" },
    drainNativeLogsToAppLogger: async () => 0,
    updateBackendBadge: () => {},
    refreshSqliteSessions: async () => {},
    refreshStoredRecordingsList: async () => {},
    showConnAlert: () => {},
    apiFetchJson: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : {};
      requests.push({ url, method: opts.method || "GET", body });
      if (url === "/api/app-logs") {
        if (failAppLogs) return { ok: false, status: 503, data: { error: "offline" } };
        return { ok: true, status: 200, data: { ok: true, imported: body.logs.length } };
      }
      if (url === "/api/sessions/import-jsonl") {
        return { ok: true, status: 201, data: { ok: true, session_id: 77, imported_count: 1, total_imported_count: 1 } };
      }
      if (url === "/api/sessions/77/samples") {
        return { ok: true, status: 200, data: { ok: true, imported: body.samples.length } };
      }
      if (url === "/api/sessions/77/app-logs") {
        return { ok: true, status: 200, data: { ok: true, imported: body.logs.length } };
      }
      return { ok: false, status: 404, data: {} };
    },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox);

  // First attempt: /api/app-logs fails -> IDs must NOT be marked synced, while rec_pending still uploads completely
  const r1 = await sandbox.syncAllPendingToCloud("auto");
  assert.equal(r1.syncedRecordings, 1);
  assert.equal(r1.appLogsUploaded, 0);
  assert.equal(recMap.get("rec_pending").cloudSessionId, 77);
  assert.ok(requests.some((r) => r.url === "/api/sessions/import-jsonl" && r.body.metadata?.recording_id === "rec_pending"));
  assert.ok(requests.some((r) => r.url === "/api/sessions/77/samples" && r.body.samples.length === 2));
  assert.ok(requests.some((r) => r.url === "/api/sessions/77/app-logs" && r.body.logs.length === 1));
  assert.ok(!requests.some((r) => r.url === "/api/sessions/10/samples"), "already-synced recording must not re-upload");

  // Second attempt: /api/app-logs recovers -> pending logs upload, rec_pending is NOT duplicated
  failAppLogs = false;
  requests.length = 0;
  const r2 = await sandbox.syncAllPendingToCloud("periodic");
  assert.equal(r2.syncedRecordings, 0);
  assert.equal(r2.appLogsUploaded, 2);
  assert.ok(!requests.some((r) => r.url === "/api/sessions/import-jsonl"), "already-uploaded rec_pending must not duplicate");

  // Third attempt: nothing new -> zero POST requests
  requests.length = 0;
  const r3 = await sandbox.syncAllPendingToCloud("periodic");
  assert.equal(r3.syncedRecordings, 0);
  assert.equal(r3.appLogsUploaded, 0);
  assert.equal(requests.length, 0);
});

test("WiCAN-OBD 0xFEE0 BLE profile writes to 0xFEE1 (data channel), not 0xFEE3 (ble_config)", () => {
  const obdCore = loadOBDCore();
  const code = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "transports.js"), "utf8");
  const sandbox = { window: null, OBDCore: obdCore, console, Date, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Error, Promise, setTimeout, clearTimeout, setInterval, clearInterval };
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox);
  const wican = sandbox.OBDTransports.BLE_PROFILES.find((p) => p.service === "0000fee0-0000-1000-8000-00805f9b34fb");
  assert.ok(wican, "0xFEE0 profile must exist");
  assert.equal(wican.notify, "0000fee1-0000-1000-8000-00805f9b34fb");
  assert.equal(wican.write, "0000fee1-0000-1000-8000-00805f9b34fb");
});

test("initELM falls back from ATSP0 to explicit CAN protocol ATSP6 when adapter returns BUS INIT: ...ERROR", async () => {
  const obdCore = loadOBDCore();
  const code = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "transports.js"), "utf8");
  let currentProto = "6";
  const sent = [];
  const mockElmBluetooth = {
    async connect(opts) {
      return { ok: true, mode: "ble", address: opts.address, name: "WiC_TEST" };
    },
    async sendCommand(opts) {
      const cmd = String(opts.cmd || "").trim().toUpperCase();
      sent.push(cmd);
      if (cmd === "ATZ") { currentProto = "6"; return { ok: true, raw: "ELM327 v1.3a" }; }
      if (cmd === "ATI") return { ok: true, raw: "OBDLink MX" };
      if (cmd === "STI") return { ok: true, raw: "?" };
      if (cmd.startsWith("ATSP")) { currentProto = cmd.slice(4); return { ok: true, raw: "OK" }; }
      if (cmd === "ATDP") return { ok: true, raw: currentProto === "0" ? "AUTO" : "ISO 15765-4 (CAN 11/500)" };
      if (cmd === "ATDPN") return { ok: true, raw: currentProto };
      if (cmd === "ATRV") return { ok: true, raw: "3.1V" };
      if (cmd === "0100") {
        if (currentProto !== "6") return { ok: true, raw: "BUS INIT: ...ERROR" };
        return { ok: true, raw: "7E8 06 41 00 BE 3E B8 11" };
      }
      if (cmd === "0120") return { ok: true, raw: "7E8 06 41 20 80 00 00 01" };
      if (cmd === "0140") return { ok: true, raw: "NO DATA" };
      return { ok: true, raw: "OK" };
    },
    async disconnect() { return { ok: true }; },
  };
  const sandbox = {
    window: null,
    OBDCore: obdCore,
    Capacitor: { isNativePlatform: () => true, Plugins: { ElmBluetooth: mockElmBluetooth } },
    performance: { now: () => Date.now() },
    console, TextEncoder, TextDecoder, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Error, Promise,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox);

  const bt = new sandbox.OBDTransports.CapacitorBluetoothTransport();
  const res = await bt.connect({ address: "7E:1E:1E:28:4A:89", transport: "ble" });
  assert.equal(res.ok, true);
  assert.equal(bt.busProtocol, "ATSP6");
  assert.ok(sent.includes("ATSP6"), "initELM must probe explicit ATSP6 after ATSP0 returns BUS INIT: ...ERROR");
  assert.ok(bt.supportedIds.includes("010C"), "must discover PIDs after locking ATSP6");
});

test("JS BLE_PROFILES matches Java ElmBluetoothPlugin DEFAULT_BLE_PROFILES exactly", () => {
  const obdCore = loadOBDCore();
  const trCode = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "transports.js"), "utf8");
  const javaCode = fs.readFileSync(
    path.join(ROOT_DIR, "mobile", "android", "app", "src", "main", "java", "com", "obd2studio", "app", "ElmBluetoothPlugin.java"),
    "utf8"
  );
  const sandbox = { window: null, OBDCore: obdCore, console, Date, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Error, Promise, setTimeout, clearTimeout, setInterval, clearInterval };
  sandbox.window = sandbox;
  vm.runInNewContext(trCode, sandbox);
  const jsProfiles = JSON.parse(JSON.stringify(
    sandbox.OBDTransports.BLE_PROFILES.map((p) => [p.service, p.notify, p.write])
  ));

  const blockMatch = javaCode.match(/DEFAULT_BLE_PROFILES\s*=\s*new\s+String\[\]\[\]\s*\{([\s\S]*?)\};/);
  assert.ok(blockMatch, "DEFAULT_BLE_PROFILES must exist in ElmBluetoothPlugin.java");
  const javaProfiles = [];
  for (const m of blockMatch[1].matchAll(/\{\s*"([^"]+)"\s*,\s*"([^"]+)"\s*,\s*"([^"]+)"\s*\}/g)) {
    javaProfiles.push([m[1].toLowerCase(), m[2].toLowerCase(), m[3].toLowerCase()]);
  }
  assert.deepEqual(javaProfiles, jsProfiles, "JS BLE_PROFILES and Java DEFAULT_BLE_PROFILES must stay in sync");
});

test("VIN validation, bus status classification, BUS_SILENT idle probe, structured error codes, and pinned root-cause logs", async () => {
  const obdCore = loadOBDCore();
  assert.equal(obdCore.normalizeAndValidateVin("KPAX62EESMP139113"), "KPAX62EESMP139113");
  assert.equal(obdCore.normalizeAndValidateVin('KPA!X62EESM"P139113'), null);
  assert.equal(obdCore.normalizeAndValidateVin("SHORT123"), null);

  assert.equal(obdCore.classifyBusStatus(""), "empty");
  assert.equal(obdCore.classifyBusStatus("BUS INIT: ...ERROR"), "bus_error");
  assert.equal(obdCore.classifyBusStatus("NO DATA"), "no_data");
  assert.equal(obdCore.classifyBusStatus("?"), "elm_error");
  assert.equal(obdCore.classifyBusStatus("7E8 03 7F 22 31"), "nrc");
  assert.equal(obdCore.classifyBusStatus("7E8 04 41 0C 0C 80"), "ok");
  assert.equal(
    obdCore.classifyBusStatus("7E8 10 13 41 8C 30 00 00 00\n7E8 21 00 00 00 00 00 FF FF\n7E8 22 C7 7F 00 00 00 00 FF"),
    "ok",
    "7F inside ISO-TP 018C payload must not trigger false-positive nrc"
  );
  assert.equal(
    obdCore.parseMode09Ascii("7E8 10 14 49 02 01 4B 50 41\n7E8 21 58 36 32 45 45 53 4D\n7E8 22 50 31 33 39 31 31 33", "02"),
    "KPAX62EESMP139113",
    "parseMode09Ascii must strip ISO-TP PCI bytes (21/22) from ATH1 VIN responses"
  );

  // Pinned root-cause errors survive ring buffer overflow
  const loggerCode = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "app-logger.js"), "utf8");
  const lsb = { window: null, console, Date, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Error };
  lsb.window = lsb;
  vm.runInNewContext(loggerCode, lsb);
  const buf = lsb.OBDAppLogger.createLogger(20);
  buf.error("ble", "root_cause_error", "first failure");
  for (let i = 0; i < 60; i++) buf.info("poll", "tick", `tick ${i}`);
  assert.ok(buf.list().some((e) => e.event === "root_cause_error"), "first root-cause error must stay pinned");

  // Structured native error code stops init immediately even without localized message
  const trCode = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "transports.js"), "utf8");
  let sentCount = 0;
  const mockErrBt = {
    async connect(opts) { return { ok: true, mode: "ble", address: opts.address, name: "WiC" }; },
    async sendCommand() {
      sentCount += 1;
      const err = new Error("generic failure");
      err.code = "ERR_WRITE_ACK_TIMEOUT";
      throw err;
    },
    async disconnect() { return { ok: true }; },
  };
  const sb = {
    window: null, OBDCore: obdCore,
    Capacitor: { isNativePlatform: () => true, Plugins: { ElmBluetooth: mockErrBt } },
    performance: { now: () => Date.now() },
    console, TextEncoder, TextDecoder, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Error, Promise,
  };
  sb.window = sb;
  vm.runInNewContext(trCode, sb);
  const btErr = new sb.OBDTransports.CapacitorBluetoothTransport();
  const rErr = await btErr.connect({ address: "AA:BB:CC:DD:EE:FF", transport: "ble" });
  assert.equal(rErr.ok, false);
  assert.equal(sentCount, 1, "structured error code ERR_WRITE_ACK_TIMEOUT must abort on ATZ");

  // BUS_SILENT stops 14-PID flooding and flags voltageValid=false for 3.1V
  const silentSent = [];
  let wake = false;
  const mockSilentBt = {
    async connect(opts) { return { ok: true, mode: "ble", address: opts.address, name: "WiC" }; },
    async sendCommand(opts) {
      const cmd = String(opts.cmd || "").trim().toUpperCase();
      silentSent.push(cmd);
      if (cmd === "ATZ") return { ok: true, raw: "ELM327 v1.3a" };
      if (cmd === "ATRV") return { ok: true, raw: "3.1V" };
      if (cmd === "0100") return { ok: true, raw: wake ? "7E8 06 41 00 BE 3E B8 11" : "BUS INIT: ...ERROR" };
      return { ok: true, raw: "OK" };
    },
    async disconnect() { return { ok: true }; },
  };
  sb.Capacitor.Plugins.ElmBluetooth = mockSilentBt;
  const btSilent = new sb.OBDTransports.CapacitorBluetoothTransport();
  await btSilent.connect({ address: "AA:BB:CC:DD:EE:FF", transport: "ble" });
  assert.equal(btSilent.busState, "BUS_SILENT");
  assert.equal(btSilent.voltageValid, false);
  silentSent.length = 0;
  await btSilent.pollIds(["010C", "0105", "010D", "010B", "0104", "ATRV"]);
  assert.equal(silentSent.length, 0, "immediate poll after BUS_SILENT must not flood PIDs");
  wake = true;
  btSilent._lastIdleProbeMs = Date.now() - 5000;
  await btSilent.pollIds(["010C", "0105", "010D"]);
  assert.equal(btSilent.busState, "OK_ECU_ONLINE");
  assert.ok(silentSent.includes("0100"), "idle probe must send 0100 to detect ECU wake-up");
});

test("CapacitorBluetoothTransport supports passive SLCAN CAN sniffing over BLE", async () => {
  const obdCore = loadOBDCore();
  const trCode = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "transports.js"), "utf8");
  const calls = [];
  let listenerCb = null;
  let removed = false;
  const mockBt = {
    async connect(opts) {
      calls.push(["connect", opts.address]);
      return { ok: true, mode: "ble", address: opts.address, name: "WiC_SLCAN" };
    },
    async sendCommand(opts) {
      calls.push(["sendCommand", opts.cmd]);
      return { ok: true, raw: "OK" };
    },
    async addListener(event, cb) {
      calls.push(["addListener", event]);
      listenerCb = cb;
      return { remove: async () => { removed = true; } };
    },
    async startMonitor(opts) {
      calls.push(["startMonitor", opts.dialect, opts.canBaud, opts.listenOnly]);
      return { ok: true };
    },
    async stopMonitor() {
      calls.push(["stopMonitor"]);
      return { ok: true };
    },
    async disconnect() {
      calls.push(["disconnect"]);
      return { ok: true };
    },
  };

  const sandbox = {
    window: null,
    OBDCore: obdCore,
    Capacitor: { isNativePlatform: () => true, Plugins: { ElmBluetooth: mockBt } },
    performance: { now: () => Date.now() },
    console, TextEncoder, TextDecoder, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Error, Promise,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(trCode, sandbox);
  sandbox.OBDTransports.rawBusBuffer.clear();

  const bt = new sandbox.OBDTransports.CapacitorBluetoothTransport();
  const conn = await bt.connect({ address: "7E:1E:1E:28:4A:89", dialect: "slcan", canBaud: 500 });
  assert.equal(conn.ok, true);
  assert.equal(conn.dialect, "slcan");
  assert.equal(bt.supportsPassiveBusMonitor(), true);
  assert.ok(!calls.some((c) => c[0] === "sendCommand"), "SLCAN BLE connect must skip initELM AT commands");

  await bt.pollIds(["010C", "0105"]);
  assert.ok(!calls.some((c) => c[0] === "sendCommand"), "pollIds must be a no-op in SLCAN mode");

  const frames = [];
  const mon = await bt.startBusMonitor({ onFrame: (f) => frames.push(f) });
  assert.equal(mon.ok, true);
  assert.deepEqual(calls.find((c) => c[0] === "startMonitor"), ["startMonitor", "slcan", 500, true]);

  listenerCb({ chunk: "t12380102030405060708\nT18DAF110" });
  listenerCb({ chunk: "4410C0FA0\n" });
  assert.equal(frames.length, 2, "must reassemble split SLCAN chunks and decode 11-bit + 29-bit frames");
  assert.equal(frames[0].can_id, "123");
  assert.equal(frames[1].can_id, "18DAF110");
  assert.equal(sandbox.OBDTransports.rawBusBuffer.list().length, 2);

  await bt.stopBusMonitor();
  assert.equal(removed, true);
  assert.ok(calls.some((c) => c[0] === "stopMonitor"));
});

test("CapacitorTcpTransport supports passive SLCAN CAN sniffing over Wi-Fi", async () => {
  const obdCore = loadOBDCore();
  const trCode = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "transports.js"), "utf8");
  const calls = [];
  let listenerCb = null;
  let removed = false;
  const mockTcp = {
    async connect(opts) {
      calls.push(["connect", opts.host, opts.port, opts.bindWifi]);
      return { ok: true, host: opts.host, port: opts.port, wifiBound: true };
    },
    async sendCommand(opts) {
      calls.push(["sendCommand", opts.cmd]);
      return { ok: true, raw: "OK" };
    },
    async addListener(event, cb) {
      calls.push(["addListener", event]);
      listenerCb = cb;
      return { remove: async () => { removed = true; } };
    },
    async startMonitor(opts) {
      calls.push(["startMonitor", opts.dialect, opts.canBaud, opts.listenOnly]);
      return { ok: true };
    },
    async stopMonitor() {
      calls.push(["stopMonitor"]);
      return { ok: true };
    },
    async disconnect() {
      calls.push(["disconnect"]);
      return { ok: true };
    },
  };

  const sandbox = {
    window: null,
    OBDCore: obdCore,
    Capacitor: { isNativePlatform: () => true, Plugins: { ElmTcp: mockTcp } },
    performance: { now: () => Date.now() },
    console, TextEncoder, TextDecoder, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Error, Promise,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(trCode, sandbox);
  sandbox.OBDTransports.rawBusBuffer.clear();

  const tcp = new sandbox.OBDTransports.CapacitorTcpTransport();
  const conn = await tcp.connect({ host: "192.168.80.1", port: 35000, dialect: "slcan", canBaud: 500 });
  assert.equal(conn.ok, true);
  assert.equal(conn.dialect, "slcan");
  assert.equal(tcp.supportsPassiveBusMonitor(), true);
  assert.ok(!calls.some((c) => c[0] === "sendCommand"), "SLCAN TCP connect must skip initELM AT commands");

  await tcp.pollIds(["010C", "0105"]);
  assert.ok(!calls.some((c) => c[0] === "sendCommand"), "pollIds must be a no-op in TCP SLCAN mode");

  const frames = [];
  const mon = await tcp.startBusMonitor({ onFrame: (f) => frames.push(f) });
  assert.equal(mon.ok, true);
  assert.deepEqual(calls.find((c) => c[0] === "startMonitor"), ["startMonitor", "slcan", 500, true]);

  listenerCb({ chunk: "t3208AABBCCDDEEFF0011\nT18DAF110" });
  listenerCb({ chunk: "441057B00\n" });
  assert.equal(frames.length, 2, "must reassemble split SLCAN TCP chunks and decode 11-bit + 29-bit frames");
  assert.equal(frames[0].can_id, "320");
  assert.equal(frames[1].can_id, "18DAF110");
  assert.equal(sandbox.OBDTransports.rawBusBuffer.list().length, 2);

  await tcp.disconnect();
  assert.equal(removed, true);
  assert.ok(calls.some((c) => c[0] === "stopMonitor"));
  assert.ok(calls.some((c) => c[0] === "disconnect"));
  const stopIdx = calls.findIndex((c) => c[0] === "stopMonitor");
  const discIdx = calls.findIndex((c) => c[0] === "disconnect");
  assert.ok(stopIdx >= 0 && discIdx > stopIdx, "disconnect must stop active monitor before closing socket");
});

test("initELM fails fast with SLCAN hint when every AT command returns empty", async () => {
  const obdCore = loadOBDCore();
  const trCode = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "transports.js"), "utf8");
  const mockBt = {
    async connect(opts) {
      return { ok: true, mode: "ble", address: opts.address, name: "WiC_588c819e087d" };
    },
    async sendCommand() {
      return { ok: false, raw: "" };
    },
    async disconnect() {
      return { ok: true };
    },
  };
  const sandbox = {
    window: null,
    OBDCore: obdCore,
    Capacitor: { isNativePlatform: () => true, Plugins: { ElmBluetooth: mockBt } },
    performance: { now: () => Date.now() },
    console, TextEncoder, TextDecoder, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Error, Promise,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(trCode, sandbox);

  const bt = new sandbox.OBDTransports.CapacitorBluetoothTransport();
  const conn = await bt.connect({ address: "7E:1E:1E:28:4A:89", dialect: "elm" });
  assert.equal(conn.ok, false);
  assert.equal(bt.mode, "disconnected");
  assert.equal(bt.busState, "NO_RESPONSE");
  assert.match(conn.message, /SLCAN/i);
});

test("ERR_MONITOR_ACTIVE does not disconnect CapacitorBluetoothTransport", async () => {
  const obdCore = loadOBDCore();
  const trCode = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "transports.js"), "utf8");
  const mockBt = {
    async connect(opts) {
      return { ok: true, mode: "ble", address: opts.address, name: "WiC_588c819e087d" };
    },
    async sendCommand() {
      const err = new Error("Monitor pasivo CAN activo; detenelo antes de enviar comandos");
      err.code = "ERR_MONITOR_ACTIVE";
      throw err;
    },
    async disconnect() {
      return { ok: true };
    },
  };
  const sandbox = {
    window: null,
    OBDCore: obdCore,
    Capacitor: { isNativePlatform: () => true, Plugins: { ElmBluetooth: mockBt } },
    performance: { now: () => Date.now() },
    console, TextEncoder, TextDecoder, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Error, Promise,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(trCode, sandbox);

  const bt = new sandbox.OBDTransports.CapacitorBluetoothTransport();
  const conn = await bt.connect({ address: "7E:1E:1E:28:4A:89", dialect: "slcan", canBaud: 500 });
  assert.equal(conn.ok, true);
  assert.equal(bt.mode, "ble");
  const res = await bt.sendAT("ATRV");
  assert.equal(res, "");
  assert.equal(bt.mode, "ble", "ERR_MONITOR_ACTIVE must keep transport connected");
});

test("uploadJsonlInChunks retries transient 503 and short-circuits deduplicated closed sessions", async () => {
  const sessCode = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "sessions.js"), "utf8");
  const reqs = [];
  let postCount = 0;
  const sandbox = {
    window: null,
    document: { getElementById: () => null },
    navigator: { onLine: true },
    OBDCore: { ProfileStore: { getActiveVehicleSlug: () => "generic_obd2" } },
    apiFetchJson: async (url, opts) => {
      reqs.push([opts?.method || "GET", url]);
      if (url === "/api/sessions/import-jsonl") {
        postCount += 1;
        if (postCount === 1) {
          return { ok: false, status: 503, data: { ok: false, error: "Temporary outage" } };
        }
        return { ok: true, status: 201, data: { ok: true, session_id: 91, imported_count: 1, total_imported_count: 1 } };
      }
      return { ok: true, status: 200, data: { ok: true } };
    },
    console, setTimeout, clearTimeout, Date, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Error, Promise,
    TextEncoder, Blob,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(sessCode, sandbox);

  const okRes = await sandbox.uploadJsonlInChunks({
    content: JSON.stringify({ command: "010C", raw_response: "7E8 04 41 0C 0C 80" }),
    filename: "retry.jsonl",
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.session_id, 91);
  assert.equal(postCount, 2, "must retry transient HTTP 503");

  let deletedId = null;
  let dedupStep = 0;
  sandbox.apiFetchJson = async (url, opts) => {
    if ((opts?.method || "GET") === "DELETE") {
      deletedId = url;
      return { ok: true, status: 200, data: { ok: true } };
    }
    dedupStep += 1;
    if (dedupStep === 1) {
      return { ok: true, status: 200, data: { ok: true, session_id: 23, status: "importing", total_imported_count: 10, deduplicated: true } };
    }
    return { ok: true, status: 200, data: { ok: true, session_id: 24, status: "closed", total_imported_count: 20, deduplicated: true } };
  };
  const dedupRes = await sandbox.uploadJsonlInChunks({
    content: JSON.stringify({ command: "010C", raw_response: "7E8 04 41 0C 0C 80" }),
    filename: "dedup.jsonl",
  });
  assert.equal(deletedId, "/api/sessions/23", "stale importing session must be deleted before retry");
  assert.equal(dedupRes.session_id, 24);
  assert.equal(dedupRes.deduplicated, true);
});

test("resolveConnectionMode and getUiSurfacePolicy separate OBD2 full vs direct/listen-only CAN", () => {
  assert.equal(OBDCore.resolveConnectionMode({ transportType: "disconnected" }), "disconnected");
  assert.equal(OBDCore.resolveConnectionMode({ transportType: "ble", dialect: "elm" }), "obd2_full");
  assert.equal(OBDCore.resolveConnectionMode({ transportType: "wifi", dialect: "stn" }), "obd2_full");
  assert.equal(OBDCore.resolveConnectionMode({ transportType: "slcan", dialect: "slcan", listenOnly: false }), "can_direct");
  assert.equal(OBDCore.resolveConnectionMode({ transportType: "wifi", dialect: "slcan", listenOnly: true }), "can_listen_only");
  assert.equal(OBDCore.resolveConnectionMode({ transportType: "ble", dialect: "slcan", listenOnly: true }), "can_listen_only");

  const obdPolicy = OBDCore.getUiSurfacePolicy("obd2_full");
  assert.equal(obdPolicy.isCanMode, false);
  assert.equal(obdPolicy.allowPolling, true);
  assert.deepEqual([...obdPolicy.visibleTabs], ["monitor", "diagnostics", "terminal", "sessions", "explore"]);
  assert.equal(obdPolicy.showBatteryBadge, true);

  const canPolicy = OBDCore.getUiSurfacePolicy("can_direct");
  assert.equal(canPolicy.isCanMode, true);
  assert.equal(canPolicy.allowPolling, false);
  assert.deepEqual([...canPolicy.visibleTabs], ["sessions", "terminal"]);
  assert.equal(canPolicy.defaultTab, "sessions");
  assert.equal(canPolicy.defaultSubTab.sessions, "rawbus");
  assert.equal(canPolicy.showBatteryBadge, false);
  assert.equal(canPolicy.showCanBanner, true);

  const listenPolicy = OBDCore.getUiSurfacePolicy("can_listen_only");
  assert.equal(listenPolicy.isListenOnly, true);
  assert.equal(listenPolicy.terminalMode, "slcan_listen");
  assert.equal(listenPolicy.badgeLabel, "CAN Pasivo");
});

test("SLCANTransport rejects NACK handshake and blocks TX/polling in listenOnly mode", async () => {
  // 1. NACK on S6 must fail closed and close port
  let nackClosed = false;
  const nackQueue = [];
  let nackCancelled = false;
  const nackPort = {
    async open() { nackQueue.length = 0; nackCancelled = false; nackClosed = false; },
    async close() { nackClosed = true; nackCancelled = true; },
    writable: {
      getWriter() {
        return {
          async write(chunk) {
            const line = new TextDecoder().decode(chunk).trim();
            if (line === "S6") nackQueue.push("\x07");
            else nackQueue.push("\r");
          },
          releaseLock() {},
        };
      },
    },
    readable: {
      getReader() {
        return {
          async read() {
            while (!nackQueue.length && !nackCancelled) await new Promise((r) => setTimeout(r, 2));
            if (nackCancelled) return { value: undefined, done: true };
            return { value: new TextEncoder().encode(nackQueue.shift()), done: false };
          },
          async cancel() { nackCancelled = true; },
          releaseLock() {},
        };
      },
    },
  };
  const nackSandbox = loadTransportsSandbox({
    navigator: { serial: { async requestPort() { return nackPort; } } },
  });
  const badSlcan = new nackSandbox.OBDTransports.SLCANTransport();
  const badRes = await badSlcan.connect({ interfaceType: "serial", baudRate: 115200, canBaud: 500 });
  assert.equal(badRes.ok, false);
  assert.match(badRes.message, /rechazó S6/i);
  assert.equal(badSlcan.mode, "disconnected");
  assert.equal(nackClosed, true);

  // 2. listenOnly=true sends L, skips TX on pollIds() and blocks sendRaw TX
  const sent = [];
  const okQueue = [];
  let okCancelled = false;
  const listenPort = {
    async open() { okQueue.length = 0; okCancelled = false; },
    async close() { okCancelled = true; },
    writable: {
      getWriter() {
        return {
          async write(chunk) {
            const line = new TextDecoder().decode(chunk).trim();
            sent.push(line);
            if (line === "V") okQueue.push("V2000\r");
            else okQueue.push("\r");
          },
          releaseLock() {},
        };
      },
    },
    readable: {
      getReader() {
        return {
          async read() {
            while (!okQueue.length && !okCancelled) await new Promise((r) => setTimeout(r, 2));
            if (okCancelled) return { value: undefined, done: true };
            return { value: new TextEncoder().encode(okQueue.shift()), done: false };
          },
          async cancel() { okCancelled = true; },
          releaseLock() {},
        };
      },
    },
  };
  const lSandbox = loadTransportsSandbox({
    navigator: { serial: { async requestPort() { return listenPort; } } },
  });
  const lSlcan = new lSandbox.OBDTransports.SLCANTransport();
  const okRes = await lSlcan.connect({ interfaceType: "serial", baudRate: 115200, canBaud: 500, listenOnly: true });
  assert.equal(okRes.ok, true, okRes.message);
  assert.deepEqual(sent.slice(0, 4), ["C", "V", "S6", "L"]);
  assert.equal(lSlcan.listenOnly, true);

  const countBefore = sent.length;
  await lSlcan.pollIds(["010C"]);
  assert.equal(sent.length, countBefore, "pollIds must never transmit in listenOnly");
  const txRes = await lSlcan.sendRaw("t7DF802010C0000000000");
  assert.equal(txRes.ok, false);
  assert.match(txRes.raw, /BLOCKED|LISTEN_ONLY/i);
  await lSlcan.disconnect();
});

test("WiFiBridgeTransport skips discoverPids when connecting in slcan mode", async () => {
  const calls = [];
  const bridgeSandbox = loadTransportsSandbox({
    fetch: async (url, opts) => {
      const body = opts?.body ? JSON.parse(opts.body) : null;
      calls.push({ url, body });
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            message: "ok",
            obd: {
              adapter_version: "SLCAN V1013 (500 kbps)",
              protocol: "SLCAN Pasivo 500 kbps (L)",
              bus_protocol: "ATSP6",
              dialect: "slcan",
              listen_only: true,
              adapter_capabilities: { supports_slcan: true, can_baud: 500 },
            },
          };
        },
      };
    },
  });
  const wt = new bridgeSandbox.OBDTransports.WiFiBridgeTransport("http://127.0.0.1:8080");
  let discoverCalled = false;
  wt.discoverPids = async () => { discoverCalled = true; };
  const res = await wt.connect("192.168.80.1", 3333, { mode: "slcan", canBaud: 500, listenOnly: true });
  assert.equal(res.ok, true);
  assert.equal(discoverCalled, false, "must not call discoverPids in slcan mode");
  assert.equal(wt.listenOnly, true);
  assert.equal(calls[0].body.listen_only, true);
});

test("connection mode UI hides OBD2 tabs in CAN mode, persists SLCAN profiles, and resets stale state on disconnect", async () => {
  function makeEl(id, extraClasses = []) {
    const classes = new Set(extraClasses);
    const attrs = new Map();
    return {
      id,
      value: "",
      checked: false,
      disabled: false,
      innerText: "",
      textContent: "",
      innerHTML: "",
      title: "",
      scrollTop: 0,
      get className() { return [...classes].join(" "); },
      set className(val) {
        classes.clear();
        String(val || "").split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
      },
      classList: {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        toggle: (c, force) => {
          const on = force !== undefined ? Boolean(force) : !classes.has(c);
          if (on) classes.add(c);
          else classes.delete(c);
          return on;
        },
        contains: (c) => classes.has(c),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) || null,
      removeAttribute: (k) => attrs.delete(k),
      querySelector: () => ({ innerText: "" }),
      querySelectorAll: () => [],
      focus() {},
    };
  }

  const els = new Map();
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, makeEl(id));
    return els.get(id);
  };
  for (const id of [
    "nav_monitor", "nav_diagnostics", "nav_terminal", "nav_sessions", "nav_explore",
    "mnav_monitor", "mnav_diagnostics", "mnav_terminal", "mnav_sessions", "mnav_explore",
    "tab_monitor", "tab_diagnostics", "tab_terminal", "tab_sessions", "tab_explore",
    "sessionsSub_recordings", "sessionsSub_rawbus", "sessionsSub_cloud", "sessionsSub_applogs",
    "batBadge", "pollBadge", "btnMatchVin", "connModeBadge", "canModeBanner",
    "canModeBannerBadge", "canModeBannerMeta", "vehicleInfoBar", "mobileBottomNavGrid",
    "connBadge", "connDot", "connText", "adapterSubtitle", "btnDisconnect",
    "btnDisconnectTop", "connModalDisconnectSection", "connModalStatusTag", "drawerToggleLabel",
    "monitorFrameCount", "reprocessSummaryBox", "udsSessionBadge", "wicanStatusBadge",
    "wicanModalStatusLine", "dtcContainer", "replayStatusBanner", "connModalTitle",
    "btnModeSelect_obd2", "btnModeSelect_can", "canModeOptionsBar", "connTabList",
    "tabBtn_ble", "tabBtn_demo", "tabBtn_wifi", "tabBtn_serial", "tabBtn_saved",
    "connPanel_saved", "connPanel_ble", "connPanel_wifi", "connPanel_serial", "connPanel_demo",
    "inpSaveConnName", "inpIp", "inpPort", "inpCanSharedBaud", "chkCanListenOnly",
    "inpBleDialect", "inpWifiDialect", "inpSerialDialect",
    "inpBleCanBaud", "inpWifiCanBaud", "inpSerialCanBaud",
    "inpBleDeviceFilter", "inpBleServiceUuid", "inpBleNotifyUuid", "inpBleWriteUuid",
    "inpBaud", "savedConnectionsList", "savedConnTabCount",
  ]) getEl(id);

  // Start on wifi panel visible so saveCurrentConnectionProfile targets wifi
  getEl("connPanel_saved").classList.add("hidden");
  getEl("connPanel_ble").classList.add("hidden");
  getEl("connPanel_serial").classList.add("hidden");
  getEl("connPanel_demo").classList.add("hidden");
  getEl("inpIp").value = "192.168.80.1";
  getEl("inpPort").value = "3333";
  getEl("inpCanSharedBaud").value = "500";
  getEl("chkCanListenOnly").checked = true;
  getEl("inpSaveConnName").value = "WiCAN Pasivo";

  const connCode = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "connections.js"), "utf8");
  const appCode = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "app.js"), "utf8");
  const storageMap = new Map();
  const sandbox = {
    window: { location: { hash: "", origin: "https://example.test" }, addEventListener() {} },
    document: {
      getElementById: (id) => els.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      body: makeEl("body"),
      activeElement: null,
    },
    history: { replaceState() {} },
    navigator: { serial: {} },
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
    },
    OBDCore: {
      ...OBDCore,
      ProfileStore: {
        backendAvailable: false,
        getActiveVehicleSlug: () => "ssangyong_musso_2022_d22dtr",
        getVehicle: () => null,
      },
    },
    OBDTransports: { isCapacitorNative: () => false },
    AppSettings: { get: () => false, set() {} },
    activeTransport: null,
    transportType: "disconnected",
    connectionMode: "disconnected",
    preferredConnectMode: "obd2",
    activeTab: "monitor",
    activeSubTabs: { diagnostics: "modules", sessions: "recordings", explore: "signals" },
    savedConnections: [],
    vehicleInfo: { vin: "KPA12345678901234" },
    lastDtcResult: { dtcs: ["P0101"] },
    prevDpfState: "active",
    lastConnectContext: null,
    isReconnecting: false,
    connectionEpoch: 0,
    isPolling: false,
    pollTimer: null,
    LOCAL_CONNECTIONS_KEY: "obd2_saved_connections",
    escapeHtml: (s) => String(s ?? ""),
    showConnAlert() {},
    _connLog() {},
    _connSpan: () => ({ end() {}, fail() {} }),
    _hasOtherOpenModal: () => false,
    syncScreenWakeLock() {},
    syncNativeKeepAliveSession: async () => {},
    refreshStoredRecordingsList() {},
    refreshSqliteSessions: async () => {},
    redrawActiveRecordingChart() {},
    drawThermalChart() {},
    renderModulesAndFunctions() {},
    renderAllSensors() {},
    renderActiveCustomView() {},
    initTerminalSuggestions() {},
    updateClientAppLogCount() {},
    renderRawBusInspector() {},
    currentRawBusRows: [],
    console, setTimeout, clearTimeout, setInterval, clearInterval, Date, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Error, Promise,
  };
  sandbox.window.OBDTransports = sandbox.OBDTransports;
  sandbox.window.OBDCore = sandbox.OBDCore;
  vm.runInNewContext(appCode, sandbox, { filename: "app.js" });
  vm.runInNewContext(connCode, sandbox, { filename: "connections.js" });

  // Switch modal to CAN Directo -> hides BLE (Web Bluetooth) and Demo, AND survives switchConnTab!
  sandbox.setPreferredConnectMode("can");
  assert.equal(getEl("tabBtn_ble").classList.contains("hidden"), true);
  assert.equal(getEl("tabBtn_demo").classList.contains("hidden"), true);
  assert.equal(getEl("canModeOptionsBar").classList.contains("hidden"), false);
  assert.equal(getEl("inpWifiDialect").value, "slcan");
  sandbox.switchConnTab("serial");
  assert.equal(getEl("tabBtn_ble").classList.contains("hidden"), true, "switchConnTab must preserve hidden on tabBtn_ble");
  assert.equal(getEl("tabBtn_demo").classList.contains("hidden"), true, "switchConnTab must preserve hidden on tabBtn_demo");
  sandbox.switchConnTab("wifi");

  // Save SLCAN profile -> preserves dialect, can_baud, listen_only, connection_mode
  await sandbox.saveCurrentConnectionProfile();
  assert.equal(sandbox.savedConnections.length, 1);
  const saved = sandbox.savedConnections[0];
  assert.equal(saved.config.dialect, "slcan");
  assert.equal(saved.config.can_baud, 500);
  assert.equal(saved.config.listen_only, true);
  assert.equal(saved.config.connection_mode, "can_listen_only");
  assert.match(sandbox._formatConnectionMeta(saved), /500 kbps/);
  assert.match(sandbox._formatConnectionMeta(saved), /Pasivo L/);

  // Apply CAN listen-only mode -> hides OBD2 tabs, auto-switches to sessions/rawbus, hides battery/poll badges
  sandbox.transportType = "wifi";
  sandbox.connectionMode = "can_listen_only";
  sandbox.activeTransport = { dialect: "slcan", listenOnly: true, canBaud: 500, adapterVersion: "WiCAN", disconnect: async () => {} };
  sandbox.applyConnectionModeUI();
  assert.equal(getEl("nav_monitor").classList.contains("hidden"), true);
  assert.equal(getEl("mnav_monitor").classList.contains("hidden"), true);
  assert.equal(getEl("nav_diagnostics").classList.contains("hidden"), true);
  assert.equal(getEl("nav_explore").classList.contains("hidden"), true);
  assert.equal(getEl("nav_sessions").classList.contains("hidden"), false);
  assert.equal(getEl("nav_terminal").classList.contains("hidden"), false);
  assert.equal(sandbox.activeTab, "sessions");
  assert.equal(sandbox.activeSubTabs.sessions, "rawbus");
  // Switching between visible tabs must keep OBD2 tabs hidden on both desktop and mobile!
  sandbox.switchMainTab("terminal");
  assert.equal(getEl("nav_monitor").classList.contains("hidden"), true, "switchMainTab must preserve hidden on nav_monitor");
  assert.equal(getEl("mnav_monitor").classList.contains("hidden"), true, "switchMainTab must preserve hidden on mnav_monitor");
  sandbox.switchMainTab("sessions");
  assert.equal(getEl("batBadge").classList.contains("hidden"), true);
  assert.equal(getEl("canModeBanner").classList.contains("hidden"), false);
  assert.equal(getEl("mobileBottomNavGrid").className.includes("grid-cols-3"), true);

  // checkWicanStatusModal must unwrap apiFetchJson { ok, status, data } envelope
  sandbox.OBDCore.ProfileStore.backendAvailable = true;
  sandbox.apiFetchJson = async () => ({
    ok: true,
    status: 200,
    data: { reachable: true, protocol: "elm327", can_mode: "normal", sleep_status: "disable", ready_for_active_tx: true },
  });
  await sandbox.checkWicanStatusModal();
  assert.match(getEl("wicanModalStatusLine").innerText, /proto=elm327.*can_mode=normal/);
  sandbox.OBDCore.ProfileStore.backendAvailable = false;

  // _shouldKeepAliveSession includes slcan
  assert.equal(sandbox._shouldKeepAliveSession("slcan"), true);

  // Disconnect resets stale state and restores full OBD2 tab bar
  getEl("batBadge").innerText = "13.8 V";
  getEl("pollBadge").innerText = "120 ms";
  getEl("monitorFrameCount").innerText = "42 tramas";
  await sandbox.disconnectOBD(true);
  assert.equal(sandbox.connectionMode, "disconnected");
  assert.equal(sandbox.lastDtcResult, null);
  assert.equal(getEl("batBadge").innerText, "-- V");
  assert.equal(getEl("pollBadge").innerText, "-- ms");
  assert.equal(getEl("monitorFrameCount").innerText, "0 tramas");
  assert.equal(getEl("nav_monitor").classList.contains("hidden"), false);
  assert.equal(getEl("mobileBottomNavGrid").className.includes("grid-cols-6"), true);

  // _CapacitorPluginTransport.sendRaw blocks TX when listenOnly is true
  const capCalls = [];
  const capSandbox = loadTransportsSandbox({
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: {
        ElmTcp: {
          async connect() { return { ok: true }; },
          async sendCommand(arg) { capCalls.push(arg); return { response: "OK" }; },
          async disconnect() { return { ok: true }; },
        },
      },
    },
  });
  const capTcp = new capSandbox.OBDTransports.CapacitorTcpTransport();
  await capTcp.connect({ host: "192.168.80.1", port: 3333, dialect: "slcan", canBaud: 500, listenOnly: true });
  const capTxRes = await capTcp.sendRaw("t7DF802010C0000000000");
  assert.equal(capTxRes.ok, false);
  assert.match(capTxRes.raw, /BLOCKED/i);
  assert.equal(capCalls.length, 0, "Capacitor TCP must not transmit in listenOnly mode");
});

test("registerPWA unregisters stale SW inside Capacitor APK instead of registering sw.js", async () => {
  const connCode = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "connections.js"), "utf8");
  let registerCalls = 0;
  let unregistered = 0;
  const deletedCaches = [];
  const sandbox = {
    window: { addEventListener() {} },
    document: { getElementById: () => null },
    navigator: {
      serviceWorker: {
        register: async () => { registerCalls += 1; },
        getRegistrations: async () => [{ unregister: async () => { unregistered += 1; } }],
      },
    },
    caches: {
      keys: async () => ["obd2-studio-v44", "obd2-studio-v45", "other-cache"],
      delete: async (k) => { deletedCaches.push(k); },
    },
    OBDTransports: { isCapacitorNative: () => true },
    console, setTimeout, clearTimeout, setInterval, clearInterval, Date, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Error, Promise,
  };
  sandbox.window.OBDTransports = sandbox.OBDTransports;
  vm.runInNewContext(connCode, sandbox, { filename: "connections.js" });
  sandbox.registerPWA();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(registerCalls, 0, "must never register sw.js inside Capacitor native APK");
  assert.equal(unregistered, 1, "must unregister stale WebView service worker");
  assert.deepEqual(deletedCaches, ["obd2-studio-v44", "obd2-studio-v45"]);
});

test("checkWicanStatusUI unwraps res.data and WiFiBridgeTransport mirrors L/O listenOnly state", async () => {
  // 1. checkWicanStatusUI in ecu-scanner.js unwraps apiFetchJson { ok, status, data }
  const badge = { textContent: "", className: "" };
  let boxVal = null;
  const ecuCode = fs.readFileSync(path.join(ROOT_DIR, "docs", "js", "ecu-scanner.js"), "utf8");
  const ecuSandbox = {
    window: {},
    document: {
      getElementById: (id) => {
        if (id === "inpWicanUrl") return { value: "http://192.168.80.1" };
        if (id === "wicanStatusBadge") return badge;
        if (id === "udsCtrlResult") return { set textContent(v) { boxVal = v; } };
        return null;
      },
    },
    OBDCore: { ProfileStore: { backendAvailable: true } },
    apiFetchJson: async () => ({
      ok: true,
      status: 200,
      data: { reachable: true, protocol: "elm327", can_mode: "normal", ready_for_active_tx: true },
    }),
    console, setTimeout, clearTimeout, Date, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Error, Promise,
  };
  vm.runInNewContext(ecuCode, ecuSandbox, { filename: "ecu-scanner.js" });
  await ecuSandbox.checkWicanStatusUI();
  assert.equal(badge.textContent, "WiCAN: normal");
  assert.match(String(boxVal), /"can_mode":\s*"normal"/);

  // 2. WiFiBridgeTransport.sendRaw mirrors L/O only when adapter replies OK
  const bridgeSandbox = loadTransportsSandbox({
    fetch: async (url, opts) => {
      const body = opts?.body ? JSON.parse(opts.body) : {};
      if (url.endsWith("/api/connect")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              ok: true,
              obd: {
                dialect: "slcan",
                listen_only: false,
                protocol: "SLCAN Raw CAN (500 kbps)",
                adapter_capabilities: { supports_slcan: true, can_baud: 500 },
              },
            };
          },
        };
      }
      if (url.endsWith("/api/raw")) {
        const raw = body.cmd === "O" ? "NACK" : "OK";
        return { ok: true, status: 200, async json() { return { ok: true, raw }; } };
      }
      return { ok: true, status: 200, async json() { return { ok: true }; } };
    },
  });
  const wt = new bridgeSandbox.OBDTransports.WiFiBridgeTransport("http://127.0.0.1:8080");
  await wt.connect("192.168.80.1", 3333, { mode: "slcan", canBaud: 500, listenOnly: false });
  assert.equal(wt.listenOnly, false);

  const lRes = await wt.sendRaw("L");
  assert.equal(lRes.ok, true);
  assert.equal(wt.listenOnly, true, "L -> OK must set local listenOnly=true");

  const blockedTx = await wt.sendRaw("t7DF802010C0000000000");
  assert.equal(blockedTx.ok, false);
  assert.match(blockedTx.raw, /BLOCKED/i);

  const oRes = await wt.sendRaw("O");
  assert.equal(oRes.ok, false, "NACK on O must report ok=false");
  assert.equal(wt.listenOnly, true, "failed O must keep listenOnly=true");
});









