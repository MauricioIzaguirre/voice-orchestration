'use strict';

import { config } from '../../config';
import { withTimeout } from '../../utils/RetryUtils';

export interface GetWeatherArgs {
  city: string;
  units?: 'metric' | 'imperial';
}

interface OWMResponse {
  name: string;
  sys: { country: string };
  weather: Array<{ description: string }>;
  main: {
    temp: number;
    feels_like: number;
    humidity: number;
  };
  wind: { speed: number };
}

export async function getWeather(args: GetWeatherArgs): Promise<string> {
  const { city, units = 'metric' } = args;
  const apiKey = config.OPENWEATHER_API_KEY;

  if (!apiKey) {
    return `I'm sorry, weather lookup is not configured. The current conditions in ${city} are unavailable.`;
  }

  const url =
    `https://api.openweathermap.org/data/2.5/weather` +
    `?q=${encodeURIComponent(city)}&units=${units}&appid=${apiKey}`;

  try {
    const data = await withTimeout<OWMResponse>(
      async () => {
        const res = await fetch(url);
        if (!res.ok) {
          const body = await res.text();
          throw new Error(`OpenWeather API error ${res.status}: ${body}`);
        }
        return res.json() as Promise<OWMResponse>;
      },
      8000,
      'getWeather'
    );

    const tempUnit = units === 'metric' ? '°C' : '°F';
    const speedUnit = units === 'metric' ? 'm/s' : 'mph';
    const description = data.weather[0]?.description ?? 'unknown conditions';

    return (
      `In ${data.name}, ${data.sys.country}: ${description}, ` +
      `${Math.round(data.main.temp)}${tempUnit} ` +
      `(feels like ${Math.round(data.main.feels_like)}${tempUnit}), ` +
      `humidity ${data.main.humidity}%, wind ${data.wind.speed} ${speedUnit}.`
    );
  } catch (err) {
    return `I couldn't retrieve the weather for ${city} right now. Please try again later.`;
  }
}
