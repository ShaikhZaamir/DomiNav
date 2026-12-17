
import React, { useEffect, useRef, useState } from "react";
import "./global.css";
import { PermissionsAndroid, Platform, SafeAreaView, ScrollView, StatusBar, Text, TouchableOpacity, View } from "react-native";
import { BleManager, Device, State, Subscription } from "react-native-ble-plx";
import { BAJAJ_BLE, encodeNavigationPacket } from "./src/navigationProtocol";

type LogLevel = "INFO" | "WARN" | "ERROR" | "DEBUG";
type LogEntry = { id: string; time: string; level: LogLevel; message: string };
type CharacteristicInfo = { uuid: string; readable: boolean; writableWithResponse: boolean; writableWithoutResponse: boolean; notifiable: boolean; indicatable: boolean };
type ServiceInfo = { uuid: string; primary: boolean; characteristics: CharacteristicInfo[] };

const SCAN_DURATION_MS = 15000;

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
    const isMountedRef = useRef(true);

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

                log("DEBUG", `Device detected: ${name} | ID: ${device.id} | RSSI: ${device.rssi ?? "N/A"} dBm`);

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

        setIsConnecting(true);
        await stopScan("connection requested");

        try {
            log("INFO", `Connecting to ${device.name || device.localName || "Unknown device"}`);
            log("DEBUG", `Device ID: ${device.id}`);

            const connected = await device.connect();

            connectedDeviceRef.current = connected;
            setConnectedDevice(connected);

            log("INFO", `Connection successful: ${connected.id}`);

            disconnectSubscriptionRef.current?.remove();

            disconnectSubscriptionRef.current = connected.onDisconnected((error, disconnectedDevice) => {
                log(error ? "ERROR" : "WARN", `Device disconnected: ${disconnectedDevice?.id ?? device.id}${error ? ` | Reason: ${error.message}` : ""}`);

                connectedDeviceRef.current = null;

                if (isMountedRef.current) {
                    setConnectedDevice(null);
                    setServices([]);
                }
            });

            log("INFO", "Starting GATT discovery");

            const discoveredDevice = await connected.discoverAllServicesAndCharacteristics();
            const discoveredServices = await discoveredDevice.services();

            log("INFO", `GATT discovery completed. Services found: ${discoveredServices.length}`);

            const serviceResults: ServiceInfo[] = [];

            for (const service of discoveredServices) {
                log("INFO", `Service: ${service.uuid} | Primary: ${service.isPrimary}`);

                const characteristics = await discoveredDevice.characteristicsForService(service.uuid);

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

            log("INFO", "GATT exploration completed");
            log("INFO", "No characteristic values were read or written");
        } catch (error: any) {
            log("ERROR", `Connection/GATT discovery failed: ${error?.message ?? String(error)}`);

            if (error?.errorCode !== undefined) log("ERROR", `BLE error code: ${error.errorCode}`);

            connectedDeviceRef.current = null;
            setConnectedDevice(null);
            setServices([]);
        } finally {
            setIsConnecting(false);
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
                <Text className="mb-5 text-sm text-slate-400">BLE Console Explorer</Text>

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
                                    </View>
                                ))}
                            </View>
                        ))}
                    </>
                )}

                <View className="mb-2 mt-5 flex-row items-center justify-between">
                    <Text className="text-lg font-bold text-white">Debug Logs ({logs.length})</Text>
                    <TouchableOpacity onPress={clearLogs}>
                        <Text className="p-2 font-bold text-blue-300">Clear</Text>
                    </TouchableOpacity>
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
