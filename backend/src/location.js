// Address validation and reverse geocoding.
// Uses OpenStreetMap Nominatim by default; tests can inject a fake provider.
import { AppError, CITY_CENTERS, normalizeCity } from './domain.js';

const NOMINATIM = 'https://nominatim.openstreetmap.org';

async function fetchJson(url) {
  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      'User-Agent': process.env.GEOCODER_USER_AGENT || 'TwiggyGenie/1.0 (student project)',
    },
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error(`Geocoder HTTP ${response.status}`);
  return response.json();
}

export async function validateAddress({ address, city }, provider) {
  const cleanAddress = String(address || '').trim();
  const cleanCity = normalizeCity(city || 'Bengaluru');
  if (cleanAddress.length < 8) {
    throw new AppError(400, 'INVALID_ADDRESS', 'Enter a fuller address with area/street and city.');
  }
  if (provider) return provider.validateAddress({ address: cleanAddress, city: cleanCity });

  try {
    const query = encodeURIComponent(`${cleanAddress}, ${cleanCity}, India`);
    const results = await fetchJson(`${NOMINATIM}/search?format=jsonv2&limit=1&addressdetails=1&q=${query}`);
    const first = results?.[0];
    if (!first) throw new AppError(400, 'ADDRESS_NOT_FOUND', 'We could not verify that address. Check the spelling or use your current location.');
    return {
      valid: true,
      address: first.display_name,
      city: cleanCity,
      lat: Number(first.lat),
      lng: Number(first.lon),
      source: 'OpenStreetMap',
    };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(503, 'ADDRESS_CHECK_UNAVAILABLE', 'Address checking is unavailable right now. Try “Use my location” or try again shortly.');
  }
}

export async function reverseGeocode({ lat, lng }, provider) {
  const latitude = Number(lat);
  const longitude = Number(lng);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    throw new AppError(400, 'INVALID_COORDINATES', 'Valid latitude and longitude are required.');
  }
  if (provider) return provider.reverseGeocode({ lat: latitude, lng: longitude });

  const nearestCity = Object.entries(CITY_CENTERS)
    .map(([city, center]) => ({ city, distance: Math.hypot(center.lat - latitude, center.lng - longitude) }))
    .sort((a, b) => a.distance - b.distance)[0]?.city || 'Bengaluru';

  try {
    const result = await fetchJson(`${NOMINATIM}/reverse?format=jsonv2&lat=${latitude}&lon=${longitude}`);
    return {
      valid: true,
      address: result.display_name || `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`,
      city: nearestCity,
      lat: latitude,
      lng: longitude,
      source: 'browser location + OpenStreetMap',
    };
  } catch {
    return {
      valid: true,
      address: `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`,
      city: nearestCity,
      lat: latitude,
      lng: longitude,
      source: 'browser location',
    };
  }
}
