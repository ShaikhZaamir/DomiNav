
export const BAJAJ_BLE = {
  serviceUUID: "0010676e-6972-6565-6e69-676e4543544f",
  navigationCharacteristicUUID: "0110676e-6972-6565-6e69-676e4543544f",
  generalCharacteristicUUID: "0210676e-6972-6565-6e69-676e4543544f",
  missedCallCharacteristicUUID: "0310676e-6972-6565-6e69-676e4543544f",
  alertsCharacteristicUUID: "0410676e-6972-6565-6e69-676e4543544f",
  playlistCharacteristicUUID: "0510676e-6972-6565-6e69-676e4543544f",
  controlCharacteristicUUID: "0A10676e-6972-6565-6e69-676e4543544f",
} as const;

export type NavigationPacketInput = {
  maneuverIcon: string;
  turnDistanceMeters: number;
  remainingDistanceMeters: number;
  eta: Date;
  roadName: string;
  gpsStatus?: 0 | 1 | 2;
  takeMeHomeAck?: number;
};

export type NavigationPacketResult = {
  bytes: number[];
  hex: string;
  checksum: number;
  byteLength: number;
};

const PACKET_LENGTH = 48;
const TEXT_START = 15;
const TEXT_MAX_LENGTH = 31;

function clampInteger(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function writeUInt16LE(
  buffer: number[],
  offset: number,
  value: number,
): void {
  const safeValue = clampInteger(value, 0, 0xffff);
  buffer[offset] = safeValue & 0xff;
  buffer[offset + 1] = (safeValue >> 8) & 0xff;
}

function writeDistance(
  buffer: number[],
  fractionOffset: number,
  wholeOffset: number,
  distanceMeters: number,
): boolean {
  const distance = Math.max(0, Math.round(distanceMeters));

  if (distance < 1000) {
    writeUInt16LE(buffer, fractionOffset, 0);
    writeUInt16LE(buffer, wholeOffset, distance);
    return true;
  }

  const kilometers = distance / 1000;
  const whole = Math.floor(kilometers);
  const fraction = Math.round((kilometers - whole) * 100);

  writeUInt16LE(buffer, fractionOffset, fraction);
  writeUInt16LE(buffer, wholeOffset, whole);

  return false;
}

function sanitizeRoadName(value: string): string {
  let text = value
    .replace(/[^0-9a-zA-Z.]/g, " ")
    .trim();

  if (text.length > TEXT_MAX_LENGTH) {
    text = `${text.slice(0, TEXT_MAX_LENGTH - 1)}.`;
  }

  return text;
}

function getEtaFields(eta: Date): {
  hour: number;
  minute: number;
  isPm: boolean;
} {
  if (Number.isNaN(eta.getTime())) {
    throw new Error("Invalid ETA date");
  }

  const hour24 = eta.getHours();
  const isPm = hour24 >= 12;
  const hour12 = hour24 % 12 || 12;

  return {
    hour: hour12,
    minute: eta.getMinutes(),
    isPm,
  };
}

function calculateChecksum(bytes: number[]): number {
  return bytes.reduce((sum, byte) => sum + byte, 0) & 0xff;
}

export function encodeNavigationPacket(
  input: NavigationPacketInput,
): NavigationPacketResult {
  if (!Number.isFinite(input.turnDistanceMeters)) {
    throw new Error("Turn distance must be a finite number");
  }

  if (!Number.isFinite(input.remainingDistanceMeters)) {
    throw new Error("Remaining distance must be a finite number");
  }

  const buffer = new Array<number>(PACKET_LENGTH).fill(0);

  const turnDistance = Math.max(0, input.turnDistanceMeters);
  const remainingDistance = Math.max(0, input.remainingDistanceMeters);

  const turnInMeters = writeDistance(
    buffer,
    2,
    4,
    turnDistance,
  );

  const remainingInMeters = writeDistance(
    buffer,
    8,
    10,
    remainingDistance,
  );

  const eta = getEtaFields(input.eta);

  let flags = 0x01;

  if (turnInMeters) {
    flags |= 0x10;
  }

  if (eta.isPm) {
    flags |= 0x80;
  }

  buffer[0] = flags;

  const icon = input.maneuverIcon.trim();

  if (icon.length > 1) {
    throw new Error("Maneuver icon must be a single character");
  }

  buffer[1] = icon.length === 0 ? 0 : icon.charCodeAt(0);

  buffer[6] = eta.minute;
  buffer[7] = eta.hour & 0x0f;

  let flags2 = 0x00;

  if (remainingInMeters) {
    flags2 |= 0x01;
  }

  const gpsStatus = input.gpsStatus ?? 1;
  flags2 |= (gpsStatus & 0x03) << 2;

  buffer[12] = flags2;
  buffer[13] = clampInteger(input.takeMeHomeAck ?? 0, 0, 0xff);

  const roadName = sanitizeRoadName(input.roadName);

  if (roadName.length > 0) {
    buffer[14] = roadName.length;

    for (let index = 0; index < roadName.length; index += 1) {
      buffer[TEXT_START + index] = roadName.charCodeAt(index);
    }
  }

  buffer[47] = calculateChecksum(buffer.slice(0, 47));

  const hex = buffer
    .map((byte) => byte.toString(16).padStart(2, "0").toUpperCase())
    .join(" ");

  return {
    bytes: buffer,
    hex,
    checksum: buffer[47],
    byteLength: buffer.length,
  };
}

export function getBajajCharacteristicUUID(
  selector: string,
): string {
  const normalizedSelector = selector.trim().toUpperCase();

  if (!/^[0-9A-F]{4}$/.test(normalizedSelector)) {
    throw new Error("Characteristic selector must be four hexadecimal characters");
  }

  return `${normalizedSelector}${BAJAJ_BLE.serviceUUID.slice(4)}`;
}
