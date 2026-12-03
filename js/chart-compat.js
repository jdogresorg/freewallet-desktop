(function(root){
    'use strict';

    // Highcharts 6 defaults the Exchange charts were designed with (highstock-release 6.0.3 JS defaults and css/highcharts.css).
    var V6_COLORS = ['#7cb5ec', '#434348', '#90ed7d', '#f7a35c', '#8085e9', '#f15c80', '#e4d354', '#2b908f', '#f45b5b', '#91e8e1'],
        V6_FONT   = '"Lucida Grande", "Lucida Sans Unicode", Arial, Helvetica, sans-serif',
        V6_DATES  = {
            millisecond: '%H:%M:%S.%L',
            second: '%H:%M:%S',
            minute: '%H:%M',
            hour: '%H:%M',
            day: '%e. %b',
            week: '%e. %b',
            month: '%b \'%y',
            year: '%Y'
        };

    // Global Highcharts options that keep the Highcharts 13 charts looking like the Highcharts 6 ones.
    function getThemeOptions(){
        var labels = { style: { color: '#666666', fontSize: '11px' } },
            title  = { style: { color: '#666666', fontSize: '12px' } };
        return {
            // Highcharts 13 follows the OS dark mode by default (palette.colorScheme 'light dark'); the app UI is light only.
            palette: {
                colorScheme: 'light',
                colors: V6_COLORS.slice(),
                light: { highlightColor: '#003399' }
            },
            // Highcharts 11+ sizes chart text in rem, and Bootstrap sets the root font size to 10px.
            chart: {
                style: { fontFamily: V6_FONT, fontSize: '12px' }
            },
            lang: {
                rangeSelectorFrom: 'From',
                rangeSelectorTo: 'To'
            },
            rangeSelector: {
                buttonTheme: { style: { fontSize: '12px' } },
                inputBoxBorderColor: '#cccccc',
                inputBoxWidth: 90,
                inputBoxHeight: 17,
                inputDateFormat: '%b %e, %Y',
                inputStyle: { color: '#333333', fontSize: '12px' },
                labelStyle: { color: '#666666', fontSize: '12px' }
            },
            xAxis: {
                dateTimeLabelFormats: V6_DATES,
                // Reserve the Highcharts 6 label height under the plot, so the price and volume panes keep their size.
                labels: { style: labels.style, distance: 8 },
                lineColor: '#ccd6eb',
                tickColor: '#ccd6eb',
                title: title
            },
            yAxis: { labels: labels, title: title },
            navigator: {
                outlineColor: '#cccccc',
                maskFill: 'rgba(102, 133, 194, 0.3)',
                xAxis: {
                    dateTimeLabelFormats: V6_DATES,
                    labels: { style: { color: '#999999', fontSize: '11px', opacity: 1, textOutline: 'none' } }
                }
            },
            scrollbar: {
                height: 14,
                buttonsEnabled: true,
                barBorderRadius: 0,
                barBackgroundColor: '#cccccc',
                barBorderColor: '#cccccc',
                barBorderWidth: 1,
                buttonBackgroundColor: '#e6e6e6',
                buttonBorderColor: '#cccccc',
                buttonArrowColor: '#666666',
                rifleColor: '#666666',
                trackBackgroundColor: '#f2f2f2',
                trackBorderColor: '#f2f2f2',
                trackBorderRadius: 0
            },
            plotOptions: {
                column: { borderRadius: 0 }
            },
            tooltip: {
                backgroundColor: 'rgba(247, 247, 247, 0.85)',
                borderRadius: 3,
                style: { color: '#333333', fontSize: '12px' }
            },
            navigation: {
                menuItemStyle: { fontSize: '12px' }
            },
            // The accessibility module is not loaded (Highcharts 6 had none); this stops the per-chart console warning.
            accessibility: { enabled: false }
        };
    }

    // Return the closest distance between x values inside [min, max], or undefined when fewer than two are inside.
    function getWindowClosestDistance(xs, min, max){
        var prev = null, best;
        for(var i = 0; i < xs.length; i++){
            var x = xs[i];
            if(x < min || x > max)
                continue;
            if(prev !== null && x > prev && (best === undefined || x - prev < best))
                best = x - prev;
            prev = x;
        }
        return best;
    }

    // Size column-type points (candles, volume) from in-window points only, as Highcharts 6 did (its columns had cropShoulder 0).
    // Highcharts 13 keeps one point outside the window, so one visible trade took a year-wide candle from a distant neighbour.
    // Uses Highcharts 13.1.1 internals (afterProcessData, getColumn, closestPointRange); recheck on any Highcharts update.
    function onAfterProcessData(){
        var series = this,
            axis   = series.xAxis,
            Column = root.Highcharts && root.Highcharts.seriesTypes && root.Highcharts.seriesTypes.column;
        if(!series.cropped || !axis || !Column || !(series instanceof Column) || typeof series.getColumn !== 'function')
            return;
        var closest = getWindowClosestDistance(series.getColumn('x', true) || [], axis.min, axis.max);
        series.closestPointRange = series.basePointRange = closest;
    }

    // Apply the theme and the column sizing hook once per Highcharts instance.
    function install(Highcharts){
        if(!Highcharts || typeof Highcharts.setOptions !== 'function' || Highcharts.freeWalletChartCompat)
            return false;
        Highcharts.freeWalletChartCompat = true;
        Highcharts.setOptions(getThemeOptions());
        if(typeof Highcharts.addEvent === 'function' && Highcharts.Series)
            Highcharts.addEvent(Highcharts.Series, 'afterProcessData', onAfterProcessData);
        return true;
    }

    root.FreeWalletCharts = {
        getThemeOptions: getThemeOptions,
        getWindowClosestDistance: getWindowClosestDistance,
        onAfterProcessData: onAfterProcessData,
        install: install
    };

    if(root.Highcharts)
        install(root.Highcharts);
})(typeof globalThis !== 'undefined' ? globalThis : this);
