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
// 2. РАЗПИСАНИЕ ДО ГАРА -> Черпи директно от razpisanie.bdz.bg (с поддържане на сесия)
// ============================================================================
app.get('/api/bdz-search', async (req, res) => {
  const fromParam = req.query.from || 'Враца';
  const toParam = req.query.to || 'София';
  
  const fromSlug = toLatin(fromParam);
  const toSlug = toLatin(toParam);
  const fromCyr = toCyrillic(fromParam);
  const toCyr = toCyrillic(toParam);
  
  let searchDate = req.query.date;
  if (!searchDate) {
    const now = new Date();
    searchDate = `${String(now.getDate()).padStart(2, '0')}.${String(now.getMonth() + 1).padStart(2, '0')}.${now.getFullYear()}`;
  } else if (searchDate.includes('-')) {
    const [y, m, d] = searchDate.split('-');
    searchDate = `${d}.${m}.${y}`;
  }

  const targetUrl = `https://razpisanie.bdz.bg/bg/${fromSlug}/${toSlug}/${searchDate}`;

  try {
    const homeRes = await axiosInstance.get('https://razpisanie.bdz.bg/bg');
    const cookies = homeRes.headers['set-cookie'] 
      ? homeRes.headers['set-cookie'].map(c => c.split(';')[0]).join('; ') 
      : '';

    const response = await axiosInstance.get(targetUrl, {
      headers: {
        'Cookie': cookies,
        'Referer': 'https://razpisanie.bdz.bg/bg',
        'X-Requested-With': 'XMLHttpRequest',
        'Accept': 'application/json, text/html, */*'
      }
    });

    if (req.query.debug === '1') {
      return res.send(typeof response.data === 'object' ? JSON.stringify(response.data, null, 2) : response.data);
    }

    const results = [];

    if (typeof response.data === 'object' && response.data !== null) {
      const list = response.data.data || response.data.results || response.data.schedules || [];
      if (Array.isArray(list)) {
        list.forEach(item => {
          results.push({
            train: item.train || item.train_number || 'Влак',
            departureStation: fromCyr,
            departureTime: item.departure || item.dep_time || '',
            actualDepartureTime: item.departure || item.dep_time || '',
            arrivalStation: toCyr,
            arrivalTime: item.arrival || item.arr_time || '',
            duration: item.duration || '',
            delayMinutes: 0
          });
        });
      }
    }

    if (results.length === 0 && typeof response.data === 'string') {
      const $ = cheerio.load(response.data);
      
      $('.schedule-item, .timetable-row, .card, tr, .list-group-item').each((_, el) => {
        if ($(el).find('.schedule-item, tr').length > 1) return;

        const text = $(el).text().replace(/\s+/g, ' ').trim();
        const times = text.match(/\b\d{2}:\d{2}\b/g);
        const trainMatch = text.match(/(БВ|ПВ|КПВ|МБВ)\s*\d+/);

        if (times && times.length >= 2) {
          const isDuplicate = results.some(r => r.departureTime === times[0] && r.arrivalTime === times[1]);
          if (!isDuplicate) {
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
        }
      });
    }

    res.json({
      source: 'razpisanie.bdz.bg',
      from: fromCyr,
      to: toCyr,
      date: searchDate,
      url: targetUrl,
      count: results.length,
      results
    });

  } catch (error) {
    res.status(500).json({
      error: 'Грешка при извличане от razpisanie.bdz.bg',
      details: error.message,
      url: targetUrl
    });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Hybrid BDZ Proxy работи на порт ${PORT}`));