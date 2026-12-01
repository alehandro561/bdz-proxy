const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

// Лек ендпойнт специално за cron-job.org (връща минимален отговор)
app.get('/ping', (req, res) => {
  res.status(200).json({ status: 'ok', timestamp: Date.now() });
});

const httpAgent = new (require('http').Agent)({ keepAlive: true });
const httpsAgent = new (require('https').Agent)({ keepAlive: true });

const axiosInstance = axios.create({
  timeout: 10000,
  httpAgent,
  httpsAgent,
  headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json,*/*;q=0.8',
    'Accept-Language': 'bg-BG,bg;q=0.9,en;q=0.8'
  }
});

const stationToLatin = {
  'враца': 'vraca',
  'софия': 'sofia',
  'мездра': 'mezdra',
  'варна': 'varna',
  'бургас': 'burgas',
  'пловдив': 'plovdiv',
  'плевен': 'pleven',
  'русе': 'ruse',
  'видин': 'vidin',
  'монтана': 'montana',
  'червен бряг': 'cherven-bryag'
};

const stationToCyrillic = {
  'vraca': 'Враца',
  'vratsa': 'Враца',
  'sofia': 'София',
  'mezdra': 'Мездра',
  'varna': 'Варна',
  'burgas': 'Бургас',
  'plovdiv': 'Пловдив',
  'pleven': 'Плевен',
  'ruse': 'Русе',
  'vidin': 'Видин',
  'montana': 'Монтана',
  'cherven-bryag': 'Червен бряг'
};

function toLatin(station) {
  if (!station) return 'vraca';
  const clean = station.trim().toLowerCase();
  return stationToLatin[clean] || clean;
}

function toCyrillic(station) {
  if (!station) return 'Враца';
  const clean = station.trim().toLowerCase();
  return stationToCyrillic[clean] || station.trim();
}

function addMinutesToTime(timeStr, minutesToAdd) {
  if (!timeStr || !timeStr.includes(':')) return timeStr;
  const [h, m] = timeStr.split(':').map(Number);
  if (isNaN(h) || isNaN(m)) return timeStr;

  const date = new Date();
  date.setHours(h, m + (minutesToAdd || 0), 0);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

app.get('/', (req, res) => {
  res.send('BDZ Hybrid Proxy: live.bdz.bg (Табло) + razpisanie.bdz.bg (Маршрути)');
});

// ============================================================================
// 1. ТАБЛО НА ЖИВО -> Черпи от live.bdz.bg
// ============================================================================
app.get('/api/bdz/:station/:type', async (req, res) => {
  const station = toLatin(req.params.station);
  const type = req.params.type || 'departures';
  const targetUrl = `https://live.bdz.bg/bg/${station}/${type}`;

  try {
    const response = await axiosInstance.get(targetUrl);
    const $ = cheerio.load(response.data);
    const items = $('.timetableItem, .list-group-item, tr').toArray();

    const trainPromises = items.map(async (el) => {
      const trainName = $(el).find('[data-toggle="tooltip"], .train-name, strong').first().text().trim();
      const stationName = $(el).find('.text-uppercase strong, .station-title, .col-5').first().text().trim();
      const scheduledTime = $(el).find('.col-3.col-lg-2, .time, td:nth-child(2)').first().text().replace(/\s+/g, ' ').trim();
      
      const delayAttr = $(el).attr('data-delay') || $(el).find('[data-delay]').attr('data-delay') || '0';
      const delay = parseInt(delayAttr, 10) || 0;
      const trainNumber = $(el).attr('data-train') || trainName.replace(/\D/g, '');

      if (!scheduledTime && !trainName) return null;

      let route = [];
      if (trainNumber) {
        try {
          const routeRes = await axiosInstance.get(`https://live.bdz.bg/bg/train/${trainNumber}`);
          const $route = cheerio.load(routeRes.data);

          $route('table tr, .route-item, .timetableItem').each((_, row) => {
            const stopStation = $route(row).find('.station-name, strong, .col-5, td:first-child').first().text().trim();
            const arrival = $route(row).find('.arrival-time, .col-3, td:nth-child(2)').first().text().trim();
            const departure = $route(row).find('.departure-time, .col-3, td:nth-child(3)').last().text().trim();

            if (stopStation && stopStation.length > 1 && !stopStation.includes('Гара')) {
              const arrTime = arrival || scheduledTime;
              const depTime = departure || scheduledTime;
              route.push({
                station: stopStation,
                scheduledArrival: arrTime,
                actualArrival: addMinutesToTime(arrTime, delay),
                scheduledDeparture: depTime,
                actualDeparture: addMinutesToTime(depTime, delay)
              });
            }
          });
        } catch (e) {}
      }

      return {
        trainNumber,
        train: trainName || `Влак ${trainNumber}`,
        station: stationName || 'Крайна гара',
        scheduledTime: scheduledTime || '--:--',
        actualTime: addMinutesToTime(scheduledTime, delay),
        delayMinutes: delay,
        route
      };
    });

    const trains = (await Promise.all(trainPromises)).filter(Boolean);
    res.json({ source: 'live.bdz.bg', station, type, count: trains.length, trains });

  } catch (error) {
    res.status(500).json({ error: 'Грешка при връзка с live.bdz.bg', details: error.message });
  }
});

// ============================================================================
// 2. РАЗПИСАНИЕ ДО ГАРА -> Черпи от razpisanie.bdz.bg
// ============================================================================
app.get('/api/bdz-search', async (req, res) => {
  const fromCyr = toCyrillic(req.query.from);
  const toCyr = toCyrillic(req.query.to);
  
  let searchDate = req.query.date;
  if (!searchDate) {
    const now = new Date();
    searchDate = `${String(now.getDate()).padStart(2, '0')}.${String(now.getMonth() + 1).padStart(2, '0')}.${now.getFullYear()}`;
  } else if (searchDate.includes('-')) {
    const [y, m, d] = searchDate.split('-');
    searchDate = `${d}.${m}.${y}`;
  }

  try {
    const initRes = await axiosInstance.get('https://razpisanie.bdz.bg/bg');
    const cookies = initRes.headers['set-cookie'] ? initRes.headers['set-cookie'].join('; ') : '';
    const $init = cheerio.load(initRes.data);
    const csrfToken = $init('meta[name="csrf-token"]').attr('content') || $init('input[name="_token"]').val() || '';

    const formData = new URLSearchParams();
    if (csrfToken) formData.append('_token', csrfToken);
    formData.append('from', fromCyr);
    formData.append('to', toCyr);
    formData.append('date', searchDate);

    const searchRes = await axiosInstance.post('https://razpisanie.bdz.bg/bg/search', formData.toString(), {
      headers: {
        'Cookie': cookies,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Referer': 'https://razpisanie.bdz.bg/bg',
        'X-CSRF-TOKEN': csrfToken
      }
    });

    if (req.query.debug === '1') {
      return res.send(searchRes.data);
    }

    const $ = cheerio.load(searchRes.data);
    const results = [];

    $('.schedule-item, .timetable-row, .card.mb-3, table tbody tr').each((_, el) => {
      const text = $(el).text().replace(/\s+/g, ' ').trim();
      const times = text.match(/\b\d{2}:\d{2}\b/g);
      const trainMatch = text.match(/(БВ|ПВ|КПВ|МБВ)\s*\d+/);

      if (times && times.length >= 2) {
        results.push({
          train: trainMatch ? trainMatch[0] : 'Влак',
          departureStation: fromCyr,
          departureTime: times[0],
          actualDepartureTime: times[0],
          arrivalStation: toCyr,
          arrivalTime: times[1],
          duration: times[2] || '',
          delayMinutes: 0
        });
      }
    });

    res.json({
      source: 'razpisanie.bdz.bg',
      from: fromCyr,
      to: toCyr,
      date: searchDate,
      count: results.length,
      results
    });

  } catch (error) {
    res.status(500).json({
      error: 'Грешка при извличане от razpisanie.bdz.bg',
      details: error.message
    });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Hybrid BDZ Proxy работи на порт ${PORT}`));