
import React, { useEffect, useRef, useState } from "react";

import { PermissionsAndroid, Platform, SafeAreaView, ScrollView, Share, StatusBar, Text, TouchableOpacity, View } from "react-native";
import { BleManager, Device, State, Subscription } from "react-native-ble-plx";
import { BAJAJ_BLE, encodeNavigationPacket } from "../protocols/dominar/navigationProtocol";

type LogLevel = "INFO" | "WARN" | "ERROR" | "DEBUG";
type LogEntry = { id: string; time: string; level: LogLevel; message: string };
type CharacteristicInfo = { uuid: string; readable: boolean; writableWithResponse: boolean; writableWithoutResponse: boolean; notifiable: boolean; indicatable: boolean };
type ServiceInfo = { uuid: string; primary: boolean; characteristics: CharacteristicInfo[] };
type CharacteristicValue = { base64: string; hex: string; source: "read" | "notification"; updatedAt: string };

const SCAN_DURATION_MS = 30000;
const CONNECT_TIMEOUT_MS = 15000;
const DISCOVERY_TIMEOUT_MS = 25000;

const withTimeout = <T,>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> =>
    new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs / 1000}s`)), timeoutMs);
        promise.then(
            (value) => { clearTimeout(timeout); resolve(value); },
            (error) => { clearTimeout(timeout); reject(error); },
        );
    });
const base64ToHex = (base64: string): string => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bits = 0;
    let bitCount = 0;
    const bytes: number[] = [];

    for (const character of base64.replace(/=+$/, "")) {
        const value = alphabet.indexOf(character);
        if (value < 0) continue;
        bits = (bits << 6) | value;
        bitCount += 6;
        if (bitCount >= 8) {
            bitCount -= 8;
            bytes.push((bits >> bitCount) & 0xff);
        }
    }

    return bytes.map((byte) => byte.toString(16).padStart(2, "0").toUpperCase()).join(" ");
};


const SAMPLE_NAVIGATION_PACKET = encodeNavigationPacket({
    maneuverIcon: "L",
    turnDistanceMeters: 250,
    remainingDistanceMeters: 3200,
    eta: new Date(2026, 11, 17, 17, 30),
    roadName: "Sample Road",
    gpsStatus: 1,
});

export default function App() {
    const [manager] = useState(() => new BleManager());
    const [bluetoothState, setBluetoothState] = useState<State>(State.Unknown);
    const [devices, setDevices] = useState<Device[]>([]);
    const [isScanning, setIsScanning] = useState(false);
    const [isConnecting, setIsConnecting] = useState(false);
    const [connectedDevice, setConnectedDevice] = useState<Device | null>(null);
    const [services, setServices] = useState<ServiceInfo[]>([]);
    const [logs, setLogs] = useState<LogEntry[]>([]);

    const scanTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const disconnectSubscriptionRef = useRef<Subscription | null>(null);
    const connectedDeviceRef = useRef<Device | null>(null);
    const characteristicSubscriptionsRef = useRef<Record<string, Subscription>>({});
    const [characteristicValues, setCharacteristicValues] = useState<Record<string, CharacteristicValue>>({});
    const isMountedRef = useRef(true);
    const gattOperationQueueRef = useRef<Promise<void>>(Promise.resolve());
    const activeReadKeysRef = useRef<Set<string>>(new Set());

    const log = (level: LogLevel, message: string) => {
        const time = new Date().toISOString();
        const entry: LogEntry = { id: `${Date.now()}-${Math.random()}`, time, level, message };
        const output = `[${time}] [${level}] ${message}`;

        if (level === "ERROR") console.error(output);
        else if (level === "WARN") console.warn(output);
        else console.log(output);

        if (isMountedRef.current) setLogs((previous) => [entry, ...previous].slice(0, 500));
    };

    useEffect(() => {
        isMountedRef.current = true;
        log("INFO", "DomiNav initialized");
        log("INFO", `Platform: ${Platform.OS} ${Platform.Version}`);
        log("INFO", "Initializing BLE manager");

        const stateSubscription = manager.onStateChange((state) => {
            setBluetoothState(state);
            log("INFO", `Bluetooth adapter state changed: ${state}`);
        }, true);

        return () => {
            isMountedRef.current = false;
            log("INFO", "Cleaning up BLE manager");

            stateSubscription.remove();

            if (scanTimeoutRef.current) clearTimeout(scanTimeoutRef.current);

            manager.stopDeviceScan();
            disconnectSubscriptionRef.current?.remove();
            manager.destroy();
        };
    }, [manager]);

    const requestBluetoothPermissions = async (): Promise<boolean> => {
        if (Platform.OS !== "android") return true;

        try {
            log("INFO", "Requesting Bluetooth permissions");

            if (Number(Platform.Version) >= 31) {
                const results = await PermissionsAndroid.requestMultiple([
                    PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
                    PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
                ]);

                Object.entries(results).forEach(([permission, result]) => log("INFO", `Permission ${permission}: ${result}`));

                const granted = Object.values(results).every((result) => result === PermissionsAndroid.RESULTS.GRANTED);
                log(granted ? "INFO" : "ERROR", `Bluetooth permissions ${granted ? "granted" : "denied"}`);

                return granted;
            }

            const result = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION);
            log("INFO", `Location permission result: ${result}`);

            return result === PermissionsAndroid.RESULTS.GRANTED;
        } catch (error) {
            log("ERROR", `Permission request failed: ${String(error)}`);
            return false;
        }
    };

    const stopScan = async (reason: string) => {
        if (scanTimeoutRef.current) {
            clearTimeout(scanTimeoutRef.current);
            scanTimeoutRef.current = null;
        }

        try {
            await manager.stopDeviceScan();
            log("INFO", `BLE scan stopped: ${reason}`);
        } catch (error) {
            log("ERROR", `Failed to stop scan: ${String(error)}`);
        }

        if (isMountedRef.current) setIsScanning(false);
    };

    const startScan = async () => {
        log("INFO", "Start BLE scan button pressed");

        if (isScanning) {
            log("WARN", "Scan already in progress");
            return;
        }

        if (bluetoothState !== State.PoweredOn) {
            log("ERROR", `Bluetooth is not powered on. State: ${bluetoothState}`);
            return;
        }

        const permissionsGranted = await requestBluetoothPermissions();

        if (!permissionsGranted) {
            log("ERROR", "Cannot scan: required permissions were not granted");
            return;
        }

        setDevices([]);
        setIsScanning(true);

        log("INFO", `Starting BLE scan for ${SCAN_DURATION_MS}ms`);

        try {
            await manager.startDeviceScan(null, { allowDuplicates: true }, (error, device) => {
                if (error) {
                    log("ERROR", `Scan callback error: ${error.message} | Code: ${error.errorCode}`);
                    stopScan("scan error");
                    return;
                }

                if (!device) {
                    log("DEBUG", "Scan callback returned an empty device");
                    return;
                }

                const name = device.name || device.localName || "Unknown BLE device";

                log("DEBUG", `Device detected: ${name} | ID: ${device.id} | RSSI: ${device.rssi ?? "N/A"} dBm | TX:${device.txPowerLevel ?? "N/A"} | Services:${device.serviceUUIDs?.join(",") ?? "none"} | Manufacturer:${device.manufacturerData ? base64ToHex(device.manufacturerData) : "none"} | ServiceData:${device.serviceData ? Object.entries(device.serviceData).map(([uuid, data]) => `${uuid}=${base64ToHex(data)}`).join(";") : "none"}`);

                setDevices((previous) => {
                    const existingIndex = previous.findIndex((item) => item.id === device.id);

                    if (existingIndex === -1) {
                        return [...previous, device].sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
                    }

                    const updated = [...previous];
                    updated[existingIndex] = device;

                    return updated.sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
                });
            });

            log("INFO", "BLE scan started successfully");

            scanTimeoutRef.current = setTimeout(() => stopScan("scan timeout"), SCAN_DURATION_MS);
        } catch (error) {
            log("ERROR", `Could not start BLE scan: ${String(error)}`);
            setIsScanning(false);
        }
    };

    const connectToDevice = async (device: Device) => {
        log("INFO", `Connect button pressed for device ${device.id}`);

        if (isConnecting) {
            log("WARN", "Another connection attempt is already in progress");
            return;
        }
        if (connectedDeviceRef.current?.id === device.id) {
            log("INFO", "Device is already connected");
            return;
        }
        if (bluetoothState !== State.PoweredOn) {
            log("ERROR", `Cannot connect: Bluetooth adapter state is ${bluetoothState}`);
            return;
        }

        setIsConnecting(true);
        await stopScan("connection requested");
        setServices([]);
        setCharacteristicValues({});

        let connected: Device | null = null;
        try {
            log("INFO", `Connecting to ${device.name || device.localName || "Unknown device"} (${device.id})`);
            try {
                connected = await withTimeout(device.connect(), CONNECT_TIMEOUT_MS, "BLE connection");
            } catch (firstError: any) {
                log("WARN", `First connection attempt failed: ${firstError?.message ?? String(firstError)}. Retrying once after cleanup.`);
                try { await manager.cancelDeviceConnection(device.id); } catch { /* best-effort cleanup */ }
                await new Promise((resolve) => setTimeout(resolve, 1200));
                connected = await withTimeout(device.connect(), CONNECT_TIMEOUT_MS, "BLE connection retry");
            }

            connectedDeviceRef.current = connected;
            setConnectedDevice(connected);
            log("INFO", `Connection established: ${connected.id}`);

            disconnectSubscriptionRef.current?.remove();
            disconnectSubscriptionRef.current = connected.onDisconnected((error, disconnectedDevice) => {
                log(error ? "ERROR" : "WARN", `Device disconnected: ${disconnectedDevice?.id ?? device.id}${error ? ` | Reason: ${error.message} | Code: ${error.errorCode}` : ""}`);
                connectedDeviceRef.current = null;
                Object.values(characteristicSubscriptionsRef.current).forEach((subscription) => subscription.remove());
                characteristicSubscriptionsRef.current = {};
                if (isMountedRef.current) {
                    setConnectedDevice(null);
                    setServices([]);
                    setCharacteristicValues({});
                }
            });

            log("INFO", `Starting GATT discovery (timeout ${DISCOVERY_TIMEOUT_MS / 1000}s)`);
            const discoveredDevice = await withTimeout(
                connected.discoverAllServicesAndCharacteristics(),
                DISCOVERY_TIMEOUT_MS,
                "GATT service/characteristic discovery",
            );
            const discoveredServices = await withTimeout(discoveredDevice.services(), 10000, "GATT services listing");
            log("INFO", `GATT discovery completed. Services found: ${discoveredServices.length}`);

            const serviceResults: ServiceInfo[] = [];
            for (const service of discoveredServices) {
                log("INFO", `Service: ${service.uuid} | Primary: ${service.isPrimary}`);
                const characteristics = await withTimeout(
                    discoveredDevice.characteristicsForService(service.uuid),
                    10000,
                    `Characteristics listing for ${service.uuid}`,
                );
                log("INFO", `Characteristics in ${service.uuid}: ${characteristics.length}`);
                const characteristicResults: CharacteristicInfo[] = characteristics.map((characteristic) => {
                    const result = {
                        uuid: characteristic.uuid,
                        readable: characteristic.isReadable,
                        writableWithResponse: characteristic.isWritableWithResponse,
                        writableWithoutResponse: characteristic.isWritableWithoutResponse,
                        notifiable: characteristic.isNotifiable,
                        indicatable: characteristic.isIndicatable,
                    };
                    log("INFO", `Characteristic ${result.uuid} | Read:${result.readable} | Write:${result.writableWithResponse || result.writableWithoutResponse} | Notify:${result.notifiable} | Indicate:${result.indicatable}`);
                    return result;
                });
                serviceResults.push({ uuid: service.uuid, primary: service.isPrimary, characteristics: characteristicResults });
            }

            setServices(serviceResults);
            log("INFO", "GATT exploration completed. No characteristic values were read or written.");
        } catch (error: any) {
            log("ERROR", `Connection/GATT exploration failed: ${error?.message ?? String(error)}`);
            if (error?.errorCode !== undefined) log("ERROR", `BLE error code: ${error.errorCode}`);
            if (error?.attErrorCode !== undefined) log("ERROR", `ATT error code: ${error.attErrorCode}`);
            connectedDeviceRef.current = null;
            setConnectedDevice(null);
            setServices([]);
            Object.values(characteristicSubscriptionsRef.current).forEach((subscription) => subscription.remove());
            characteristicSubscriptionsRef.current = {};
            disconnectSubscriptionRef.current?.remove();
            disconnectSubscriptionRef.current = null;
            try {
                await manager.cancelDeviceConnection(device.id);
                log("INFO", "Cleanup: cancelled device connection after failed exploration");
            } catch (cleanupError: any) {
                log("WARN", `Cleanup cancellation result: ${cleanupError?.message ?? String(cleanupError)}`);
            }
        } finally {
            if (isMountedRef.current) setIsConnecting(false);
        }
    };

    const characteristicKey = (serviceUUID: string, characteristicUUID: string) =>
        `${serviceUUID.toLowerCase()}::${characteristicUUID.toLowerCase()}`;

    const readCharacteristic = async (serviceUUID: string, characteristicUUID: string) => {
        const device = connectedDeviceRef.current;
        if (!device) {
            log("WARN", "Read skipped: no connected device");
            return;
        }

        const key = characteristicKey(serviceUUID, characteristicUUID);
        if (activeReadKeysRef.current.has(key)) {
            log("WARN", `Read skipped: ${characteristicUUID} already has a read in progress`);
            return;
        }
        activeReadKeysRef.current.add(key);

        try {
            log("INFO", `Queueing read for characteristic ${characteristicUUID}`);
            const readOperation = gattOperationQueueRef.current.then(async () => {
                if (connectedDeviceRef.current?.id !== device.id) throw new Error("Device disconnected before queued read");
                log("INFO", `Reading characteristic ${characteristicUUID}`);
                return withTimeout(device.readCharacteristicForService(serviceUUID, characteristicUUID), 10000, `Read ${characteristicUUID}`);
            });
            gattOperationQueueRef.current = readOperation.then(() => undefined, () => undefined);
            const result = await readOperation;
            if (!result.value) {
                log("WARN", `Characteristic ${characteristicUUID} returned no value`);
                return;
            }

            const value: CharacteristicValue = {
                base64: result.value,
                hex: base64ToHex(result.value),
                source: "read",
                updatedAt: new Date().toISOString(),
            };
            setCharacteristicValues((previous) => ({
                ...previous,
                [characteristicKey(serviceUUID, characteristicUUID)]: value,
            }));
            log("INFO", `Read value | HEX: ${value.hex || "(empty)"} | Base64: ${value.base64}`);
        } catch (error: any) {
            log("ERROR", `Characteristic read failed: ${error?.message ?? String(error)}`);
            if (error?.errorCode !== undefined) log("ERROR", `BLE error code: ${error.errorCode}`);
        } finally {
            activeReadKeysRef.current.delete(key);
        }
    };

    const toggleNotifications = (serviceUUID: string, characteristicUUID: string) => {
        const key = characteristicKey(serviceUUID, characteristicUUID);
        const existing = characteristicSubscriptionsRef.current[key];

        if (existing) {
            existing.remove();
            delete characteristicSubscriptionsRef.current[key];
            log("INFO", `Stopped notifications for ${characteristicUUID}`);
            return;
        }

        const device = connectedDeviceRef.current;
        if (!device) {
            log("WARN", "Notifications skipped: no connected device");
            return;
        }

        try {
            let subscription: Subscription;
            subscription = device.monitorCharacteristicForService(
                serviceUUID,
                characteristicUUID,
                (error, result) => {
                    if (error) {
                        log("ERROR", `Notification error for ${characteristicUUID}: ${error.message}`);
                        subscription?.remove();
                        delete characteristicSubscriptionsRef.current[key];
                        return;
                    }

                    if (!result?.value) return;
                    const value: CharacteristicValue = {
                        base64: result.value,
                        hex: base64ToHex(result.value),
                        source: "notification",
                        updatedAt: new Date().toISOString(),
                    };
                    setCharacteristicValues((previous) => ({ ...previous, [key]: value }));
                    log("DEBUG", `Notification ${characteristicUUID} | HEX: ${value.hex} | Base64: ${value.base64}`);
                },
            );
            characteristicSubscriptionsRef.current[key] = subscription;
            log("INFO", `Listening for notifications on ${characteristicUUID}`);
        } catch (error: any) {
            log("ERROR", `Could not enable notifications: ${error?.message ?? String(error)}`);
        }
    };

    const disconnectDevice = async () => {
        const device = connectedDeviceRef.current;

        if (!device) {
            log("WARN", "No connected device to disconnect");
            return;
        }

        log("INFO", `Disconnecting device: ${device.id}`);

        try {
            await manager.cancelDeviceConnection(device.id);
            log("INFO", "Disconnect request completed");
        } catch (error) {
            log("ERROR", `Disconnect failed: ${String(error)}`);
        }
    };

    const exportLogs = async () => {
        const report = [
            "DomiNav BLE diagnostic report",
            `Generated: ${new Date().toISOString()}`,
            `Platform: ${Platform.OS} ${Platform.Version}`,
            `Bluetooth: ${bluetoothState}`,
            `Connected device: ${connectedDeviceRef.current?.id ?? "none"}`,
            "",
            ...logs.slice().reverse().map((entry) => `${entry.time} [${entry.level}] ${entry.message}`),
        ].join("\\n");
        try {
            await Share.share({ title: "DomiNav BLE diagnostics", message: report });
            log("INFO", "Diagnostic log share sheet opened");
        } catch (error: any) {
            log("ERROR", `Could not share diagnostic logs: ${error?.message ?? String(error)}`);
        }
    };

    const clearLogs = () => {
        setLogs([]);
        console.log("[DomiNav] In-app logs cleared");
    };

    const levelColor: Record<LogLevel, string> = {
        INFO: "text-emerald-300",
        WARN: "text-amber-300",
        ERROR: "text-red-400",
        DEBUG: "text-blue-300",
    };

    return (
        <SafeAreaView className="flex-1 bg-slate-950">
            <StatusBar barStyle="light-content" />

            <ScrollView className="flex-1" contentContainerClassName="p-4 pb-10">
                <Text className="text-3xl font-extrabold text-white">DomiNav</Text>
                <Text className="mb-2 text-sm text-slate-400">BLE Console Explorer · 30-second scan</Text>
                <Text className="mb-5 text-xs text-amber-300">Read and notification testing only. BLE writes are intentionally disabled.</Text>

                <View className="mb-4 rounded-xl border border-amber-700 bg-slate-900 p-4">
                    <Text className="text-base font-bold text-amber-300">Bajaj Protocol Preview — Unverified</Text>
                    <Text className="mt-2 text-xs text-slate-300">Vendor service UUID</Text>
                    <Text className="mt-1 font-mono text-[10px] text-white">{BAJAJ_BLE.serviceUUID}</Text>
                    <Text className="mt-3 text-xs text-slate-300">Navigation characteristic UUID (candidate)</Text>
                    <Text className="mt-1 font-mono text-[10px] text-white">{BAJAJ_BLE.navigationCharacteristicUUID}</Text>
                    <Text className="mt-3 text-xs font-bold text-amber-200">Sample packet · preview only · no BLE writes</Text>
                    <Text className="mt-1 text-xs text-slate-300">Length: {SAMPLE_NAVIGATION_PACKET.byteLength} bytes</Text>
                    <Text className="mt-1 text-xs text-slate-300">Checksum byte: 0x{SAMPLE_NAVIGATION_PACKET.checksum.toString(16).padStart(2, "0").toUpperCase()}</Text>
                    <Text className="mt-2 font-mono text-[10px] leading-4 text-emerald-300">{SAMPLE_NAVIGATION_PACKET.hex}</Text>
                </View>

                <View className="mb-4 rounded-xl bg-slate-800 p-4">
                    <Text className="text-xs text-slate-400">Bluetooth Adapter</Text>
                    <Text className={`mt-1 text-lg font-bold ${bluetoothState === State.PoweredOn ? "text-emerald-400" : "text-amber-400"}`}>
                        {bluetoothState}
                    </Text>
                </View>

                <View className="mb-5 flex-row gap-2">
                    <TouchableOpacity className={`flex-1 rounded-lg p-3 ${isScanning ? "bg-slate-600" : "bg-blue-600"}`} disabled={isScanning} onPress={startScan}>
                        <Text className="text-center text-sm font-bold text-white">{isScanning ? "Scanning..." : "Start BLE Scan"}</Text>
                    </TouchableOpacity>

                    <TouchableOpacity className="rounded-lg bg-slate-600 p-3" onPress={() => stopScan("manual stop")}>
                        <Text className="text-center text-sm font-bold text-white">Stop Scan</Text>
                    </TouchableOpacity>
                </View>

                <Text className="mb-2 mt-4 text-lg font-bold text-white">Nearby Devices ({devices.length})</Text>

                {devices.length === 0 ? (
                    <Text className="py-3 text-sm text-slate-400">No devices found yet. Start scanning.</Text>
                ) : (
                    devices.map((device) => {
                        const name = device.name || device.localName || "Unknown BLE device";
                        const isCurrentDevice = connectedDevice?.id === device.id;

                        return (
                            <View key={device.id} className="mb-3 rounded-xl bg-slate-800 p-4">
                                <Text className="text-base font-bold text-white">{name}</Text>
                                <Text className="mt-1 text-xs text-slate-400">ID: {device.id}</Text>
                                <Text className="mt-1 text-xs text-slate-400">RSSI: {device.rssi ?? "N/A"} dBm</Text>
                                <Text className="mt-1 text-xs text-slate-400">TX Power: {device.txPowerLevel ?? "N/A"} dBm</Text>
                                <Text className="mt-1 text-xs text-slate-400">Advertised Services: {device.serviceUUIDs?.length ? device.serviceUUIDs.join(", ") : "None reported"}</Text>
                                <Text className="mt-1 text-xs text-slate-400">Manufacturer Data (HEX): {device.manufacturerData ? base64ToHex(device.manufacturerData) : "N/A"}</Text>
                                <Text className="mt-1 text-xs text-slate-400">Service Data: {device.serviceData ? Object.entries(device.serviceData).map(([uuid, data]) => `${uuid}: ${base64ToHex(data)}`).join(" | ") : "N/A"}</Text>

                                <TouchableOpacity className={`mt-3 rounded-lg p-3 ${isCurrentDevice ? "bg-emerald-700" : "bg-blue-600"}`} disabled={isConnecting || isCurrentDevice} onPress={() => connectToDevice(device)}>
                                    <Text className="text-center text-sm font-bold text-white">
                                        {isCurrentDevice ? "Connected" : isConnecting ? "Connecting..." : "Connect & Explore"}
                                    </Text>
                                </TouchableOpacity>
                            </View>
                        );
                    })
                )}

                {connectedDevice && (
                    <View className="mt-4 rounded-xl bg-emerald-950 p-4">
                        <Text className="text-lg font-bold text-white">Connected Device</Text>
                        <Text className="mt-1 text-xs text-slate-300">{connectedDevice.id}</Text>

                        <TouchableOpacity className="mt-3 rounded-lg bg-red-600 p-3" onPress={disconnectDevice}>
                            <Text className="text-center font-bold text-white">Disconnect</Text>
                        </TouchableOpacity>
                    </View>
                )}

                {services.length > 0 && (
                    <>
                        <Text className="mb-2 mt-5 text-lg font-bold text-white">GATT Explorer ({services.length} services)</Text>

                        {services.map((service) => (
                            <View key={service.uuid} className="mb-3 rounded-xl bg-slate-800 p-4">
                                <Text className="text-sm font-bold text-blue-300">Service: {service.uuid}</Text>
                                <Text className="mt-1 text-xs text-slate-400">Primary: {String(service.primary)}</Text>

                                {service.characteristics.map((characteristic) => (
                                    <View key={`${service.uuid}-${characteristic.uuid}`} className="mt-3 rounded-lg bg-slate-950 p-3">
                                        <Text className="text-xs font-bold text-slate-200">{characteristic.uuid}</Text>
                                        {characteristic.uuid.toLowerCase() === BAJAJ_BLE.navigationCharacteristicUUID.toLowerCase() && (
                                            <Text className="mt-1 text-xs font-bold text-amber-300">Candidate navigation characteristic — protocol unverified</Text>
                                        )}
                                        {characteristic.uuid.toLowerCase() === BAJAJ_BLE.serviceUUID.toLowerCase() && (
                                            <Text className="mt-1 text-xs font-bold text-amber-300">Candidate Bajaj vendor service</Text>
                                        )}
                                        <Text className="mt-1 text-xs text-slate-400">
                                            Read: {String(characteristic.readable)} | Write: {String(characteristic.writableWithResponse || characteristic.writableWithoutResponse)}
                                        </Text>
                                        <Text className="mt-1 text-xs text-slate-400">
                                            Notify: {String(characteristic.notifiable)} | Indicate: {String(characteristic.indicatable)}
                                        </Text>
                                        <View className="mt-3 flex-row gap-2">
                                            {characteristic.readable && (
                                                <TouchableOpacity className="rounded-lg bg-indigo-700 px-3 py-2" onPress={() => readCharacteristic(service.uuid, characteristic.uuid)}>
                                                    <Text className="text-xs font-bold text-white">Read Value</Text>
                                                </TouchableOpacity>
                                            )}
                                            {(characteristic.notifiable || characteristic.indicatable) && (
                                                <TouchableOpacity
                                                    className={`rounded-lg px-3 py-2 ${characteristicSubscriptionsRef.current[characteristicKey(service.uuid, characteristic.uuid)] ? "bg-amber-700" : "bg-emerald-700"}`}
                                                    onPress={() => toggleNotifications(service.uuid, characteristic.uuid)}
                                                >
                                                    <Text className="text-xs font-bold text-white">
                                                        {characteristicSubscriptionsRef.current[characteristicKey(service.uuid, characteristic.uuid)] ? "Stop Listener" : "Listen"}
                                                    </Text>
                                                </TouchableOpacity>
                                            )}
                                        </View>
                                        {characteristicValues[characteristicKey(service.uuid, characteristic.uuid)] && (
                                            <View className="mt-3 rounded-md bg-slate-900 p-2">
                                                <Text className="text-[10px] font-bold text-emerald-300">
                                                    {characteristicValues[characteristicKey(service.uuid, characteristic.uuid)].source.toUpperCase()} VALUE · {characteristicValues[characteristicKey(service.uuid, characteristic.uuid)].updatedAt}
                                                </Text>
                                                <Text className="mt-1 text-[10px] text-slate-300">HEX: {characteristicValues[characteristicKey(service.uuid, characteristic.uuid)].hex || "(empty)"}</Text>
                                                <Text className="mt-1 text-[10px] text-slate-300">Base64: {characteristicValues[characteristicKey(service.uuid, characteristic.uuid)].base64}</Text>
                                            </View>
                                        )}
                                    </View>
                                ))}
                            </View>
                        ))}
                    </>
                )}

                <View className="mb-2 mt-5 flex-row items-center justify-between">
                    <Text className="text-lg font-bold text-white">Debug Logs ({logs.length})</Text>
                    <View className="flex-row">
                        <TouchableOpacity onPress={exportLogs}>
                            <Text className="p-2 font-bold text-emerald-300">Export</Text>
                        </TouchableOpacity>
                        <TouchableOpacity onPress={clearLogs}>
                            <Text className="p-2 font-bold text-blue-300">Clear</Text>
                        </TouchableOpacity>
                    </View>
                </View>

                <View className="max-h-96 rounded-xl bg-black p-3">
                    {logs.length === 0 ? (
                        <Text className="py-3 text-sm text-slate-400">Logs will appear here.</Text>
                    ) : (
                        logs.map((entry) => (
                            <Text key={entry.id} className={`mb-1 font-mono text-[10px] leading-4 ${levelColor[entry.level]}`}>
                                {entry.time} [{entry.level}] {entry.message}
                            </Text>
                        ))
                    )}
                </View>
            </ScrollView>
        </SafeAreaView>
    );
}

