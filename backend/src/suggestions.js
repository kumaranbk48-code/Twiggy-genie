// Time + weather suggestions.
// Weather comes from Open-Meteo (no API key). If weather fails, time-only
// suggestions still work.
import { CITY_CENTERS } from './domain.js';

function weatherLabel(code, temperature) {
  if ([51, 53, 55, 61, 63, 65, 80, 81, 82, 95, 96, 99].includes(code)) return 'rainy';
  if (temperature >= 32) return 'hot';
  if (temperature <= 18) return 'cool';
  return 'pleasant';
}

export async function getSuggestions(user, provider) {
  const location = Number.isFinite(user.lat) && Number.isFinite(user.lng)
    ? { lat: user.lat, lng: user.lng }
    : CITY_CENTERS[user.city] || CITY_CENTERS.Bengaluru;
  const now = new Date();
  const hour = Number(new Intl.DateTimeFormat('en-IN', {
    hour: 'numeric', hour12: false, timeZone: 'Asia/Kolkata',
  }).format(now));

  let weather = null;
  try {
    if (provider) {
      weather = await provider(location);
    } else {
      const locations = [location, CITY_CENTERS[user.city] || CITY_CENTERS.Bengaluru];
      for (const loc of locations) {
        if (!Number.isFinite(loc.lat) || !Number.isFinite(loc.lng)) continue;
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${loc.lat}&longitude=${loc.lng}&current=temperature_2m,weather_code&timezone=Asia%2FKolkata`;
        const response = await fetch(url, { signal: AbortSignal.timeout(5000) }).catch(() => null);
        if (response?.ok) {
          const data = await response.json();
          if (data.current) {
            weather = { temperature_c: data.current.temperature_2m, code: data.current.weather_code };
            break;
          }
        }
      }
    }
  } catch {
    weather = null;
  }
  if (!weather && !provider) {
    try {
      const response = await fetch(`https://wttr.in/${location.lat},${location.lng}?format=j1`, {
        signal: AbortSignal.timeout(5000),
        headers: { 'User-Agent': 'TwiggyGenie/1.0' },
      });
      if (response.ok) {
        const data = await response.json();
        const current = data.current_condition?.[0];
        if (current) {
          const desc = String(current.weatherDesc?.[0]?.value || '').toLowerCase();
          weather = {
            temperature_c: Number(current.temp_C),
            code: /rain|drizzle|thunder/.test(desc) ? 61 : 0,
          };
        }
      }
    } catch { weather = null; }
  }

  const condition = weather ? weatherLabel(weather.code, weather.temperature_c) : null;
  let meal = 'lunch';
  let ideas = ['Veg thali under ₹350', 'Biryani under ₹350', 'Light healthy lunch'];
  if (hour < 11) {
    meal = 'breakfast';
    ideas = ['Idli sambar under ₹250', 'Masala dosa under ₹300', 'Light breakfast under ₹250'];
  } else if (hour >= 16 && hour < 19) {
    meal = 'evening snack';
    ideas = ['Chaat under ₹200', 'Pani puri under ₹200', 'Spicy snack under ₹250'];
  } else if (hour >= 19) {
    meal = 'dinner';
    ideas = ['Light dinner under ₹350', 'Paneer dinner under ₹400', 'Spicy dinner under ₹350'];
  }

  if (condition === 'rainy') ideas = ['Hot spicy food under ₹350', 'Masala dosa under ₹300', ...ideas.slice(0, 1)];
  if (condition === 'hot') ideas = ['Light salad under ₹300', 'Dessert under ₹200', ...ideas.slice(0, 1)];
  if (condition === 'cool') ideas = ['Spicy dinner under ₹350', 'Hot North Indian food under ₹400', ...ideas.slice(0, 1)];

  return {
    city: user.city,
    meal,
    weather: weather ? { ...weather, condition } : null,
    suggestions: [...new Set(ideas)].slice(0, 4).map((text) => ({ text, message: text })),
  };
}
