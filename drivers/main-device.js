const Homey = require('homey');
const Synology = require('../lib/synology');
const FTP = require('../lib/synology/ftp');
const { sleep, hash, decrypt, encrypt, hoursMinutes, splitTime, removeFile, getFileName, getFilePath, maskSettings } = require('../lib/helpers');

module.exports = class mainDevice extends Homey.Device {
    async onInit() {
        try {
            const settings = this.getSettings();

            this.homey.app.log('[Device] - init =>', this.getName());
            this.homey.app.setDevices(this);

            this.homey.app.setDebugLogging(settings.debug);

            if(!settings.mac || settings.mac.length < 8) {
                await this.findMacAddress();
            }

            if(!settings.encrypted_password || !settings.passwd.includes('+')) {
                await this.savePassword({...settings, encrypted_password: true, encrypted_password_fix: true });
            } 

            await this.checkCapabilities();

            await this.setSynoClient();

            this.registerCapabilityListener('onoff', this.onCapability_ON_OFF.bind(this));
            this.registerCapabilityListener('onoff_override', this.onCapability_ON_OFF_OVERRIDE.bind(this));
            this.registerCapabilityListener('action_reboot', this.onCapability_REBOOT.bind(this));
            this.registerCapabilityListener('action_update_data', this.onCapability_UPDATE_DATA.bind(this));

            await this.checkOnOffState();
            await this.setCapabilityValues();

            if(settings.enable_interval) {
                await this.checkOnOffStateInterval(settings.update_interval);
                await this.setCapabilityValuesInterval(settings.update_interval);
            }

            await this.setAvailable();
        } catch (error) {
            this.homey.app.log(`[Device] ${this.getName()} - OnInit Error`, error);
        }
    }

    async onSettings({ oldSettings, newSettings, changedKeys }) {
        this.homey.app.log(`[Device] ${this.getName()} - oldSettings`, maskSettings(oldSettings));
        this.homey.app.log(`[Device] ${this.getName()} - newSettings`, maskSettings(newSettings));

        const newPassword = newSettings.passwd !== oldSettings.passwd;
        const newOtp = !!newSettings.otp_code && newSettings.otp_code !== oldSettings.otp_code;

        if(newOtp) {
            // Throws when the login fails, so the settings are not saved
            const device_id = await this.loginWithOtp(newSettings, newPassword);
            newSettings = {...newSettings, device_id, otp_code: ''};
        }

        if(this.onPollInterval || this.onOnOffPollInterval) {
            this.clearIntervals();
        }

        if(newPassword) {
            await this.setSynoClient({...newSettings, passwd: encrypt(newSettings.passwd)});
        } else {
            await this.setSynoClient(newSettings);
        }

        if(newSettings.enable_interval) {
            await this.checkOnOffStateInterval(newSettings.update_interval);
            await this.setCapabilityValuesInterval(newSettings.update_interval);
        }

        // Settings can't be changed while onSettings is pending, so these are saved with a delay
        if(newPassword) {
            this.savePassword(newSettings, 2000).catch(e => this.homey.app.error(e));
        } else if(newOtp) {
            this.saveDeviceId(newSettings.device_id, 2000).catch(e => this.homey.app.error(e));
        }

        if(newOtp) {
            this.checkOnOffState()
                .then(() => this.setCapabilityValues())
                .catch(e => this.homey.app.error(e));
        }
    }

    /**
     * Exchange a 2FA code for a new device token. Codes are only valid for a short time,
     * so this has to happen right away instead of on the next poll.
     */
    async loginWithOtp(settings, plainPassword) {
        try {
            const client = new Synology({
                ...settings,
                passwd: plainPassword ? settings.passwd : decrypt(settings.passwd),
                otp_code: String(settings.otp_code).replace(/\s/g, ''),
                device_id: null
            });
            const login = await client._login();

            if(!login.did) {
                throw new Error('No device token received');
            }

            this.homey.app.log(`[Device] ${this.getName()} - loginWithOtp - new device token received`);

            return login.did;
        } catch (error) {
            this.homey.app.error(`[Device] ${this.getName()} - loginWithOtp - error`, error);
            throw new Error(this.homey.__("pair.error"));
        }
    }

    async saveDeviceId(device_id, delay = 0) {
        if(delay > 0) {
            await sleep(delay);
        }

        await this.setSettings({device_id, otp_code: ''});
    }

    async savePassword(settings, delay = 0) {
        this.homey.app.log(`[Device] ${this.getName()} - savePassword - encrypted`);
        
        if(delay > 0) {
            await sleep(delay);
        }

        await this.setSettings({...settings, passwd: encrypt(settings.passwd)});
    }

    async setSynoClient(overrideSettings = null) {
        const settings = overrideSettings ? overrideSettings : this.getSettings();
        this.config = {...settings, passwd: decrypt(settings.passwd)};
        
        await this.homey.app.setDebugLogging(settings.debug);

        this.homey.app.log(`[Device] - ${this.getName()} => setSynoClient Got config`, maskSettings(this.config));

        this._synoClient = await new Synology(this.config);
        this._ftp = await new FTP({...this.config, port: this.config.sftp_port, path_prefix: '/home/homey-synology/'});
    }

    async findMacAddress() {
        try {
            const discoveryStrategy = this.homey.discovery.getStrategy("diskstation_discovery");

            // Use the discovery results that were already found
            const initialDiscoveryResults = discoveryStrategy.getDiscoveryResults();
            for (const discoveryResult of Object.values(initialDiscoveryResults)) {
                this.homey.app.log(`[Device] ${this.getName()} - findMacAddress =>`, discoveryResult);

                if(discoveryResult.txt && discoveryResult.txt.vendor === 'Synology') {
                    const mac = discoveryResult.txt.mac_address.split('|');
                    const settings = this.getSettings();

                    await this.setSettings({...settings, mac: mac[0]});

                    this.homey.app.log(`[Device] ${this.getName()} - findMacAddress - address =>`, mac);
                }
            }
        } catch (error) {
            this.homey.app.log(error)
        }
    }

    async onCapability_ON_OFF(value) {
        const settings = this.getSettings();

        try {
            if(!value && settings && settings.override_onoff) {
                throw new Error(this.homey.__("diskstation.override_onoff"));
            }

            if(value) {
                this.homey.app.log(`[Device] ${this.getName()} - onoff - wakeUp`);
                
                await this._synoClient.wakeUp();
                await this.setWarning(this.homey.__("diskstation.wol"));
            } else {
                this.homey.app.log(`[Device] ${this.getName()} - onoff - shutdown`);
                
                await this._synoClient.shutdown();

                if(settings.enable_interval) {
                    await this.setUnavailable(this.homey.__("diskstation.shutdown"));
                }
                
                await sleep(6000);
            }

            return Promise.resolve(true);
        } catch (e) {
            this.homey.app.error(e);
            return Promise.reject(e);
        }
    }

    async onCapability_ON_OFF_OVERRIDE() {
        try {
            throw new Error(this.homey.__("diskstation.quickaction_onoff"));
        } catch (e) {
            this.homey.app.error(e);
            return Promise.reject(e);
        }
    }

    async onCapability_REBOOT(value) {
        try {
           this.homey.app.log(`[Device] ${this.getName()} - onCapability_REBOOT`, value);

           this.setStoreValue('rebooting', true);
           this.setValue('action_reboot', false);

           await this._synoClient.reboot();
           
           this.setUnavailable(this.homey.__("diskstation.reboot"));

           await this.clearIntervals();
           this.checkOnOffStateInterval(60);

            return Promise.resolve(true);
        } catch (e) {
            this.homey.app.error(e);
            return Promise.reject(e);
        }
    }

    async onCapability_UPDATE_DATA(value) {
        try {
           this.homey.app.log(`[Device] ${this.getName()} - onCapability_UPDATE_DATA`, value);

           this.setValue('action_update_data', false);

           this.checkOnOffState();
           this.setCapabilityValues();

            return Promise.resolve(true);
        } catch (e) {
            this.homey.app.error(e);
            return Promise.reject(e);
        }
    }

    async onCapability_UPLOAD_FILE(value, hashed = false) {
        try {
           let filePath = null;
           let fileName = null;

           this.homey.app.log(`[Device] ${this.getName()} - onCapability_UPLOAD_FILE`, value);

            if(!!value.localUrl) {
                fileName = hashed ? `${hash()}.jpg` : `${value.id}.jpg`;
                filePath = await getFilePath(value.localUrl, fileName);

                this.homey.app.log(`[Device] ${this.getName()} - onCapability_UPLOAD_FILE - uploading Image`, value.localUrl, value.id);
                
            } else if(typeof value === 'string') {
                fileName = await getFileName(value, hashed);
                filePath = await getFilePath(value, fileName);
            
                this.homey.app.log(`[Device] ${this.getName()} - onCapability_UPLOAD_FILE - uploading File`, value, fileName);
            }
           
            if(!fileName.includes('.')) {
                throw new Error(this.homey.__("diskstation.file_invalid"));
            }

            this.homey.app.log(`[Device] ${this.getName()} - onCapability_UPLOAD_FILE - FTP`, filePath, fileName);
            await this._ftp.upload(filePath, fileName);

            await sleep(200);
            await removeFile(filePath);

            return Promise.resolve(true);
        } catch (e) {
            this.homey.app.error(e);
            return Promise.reject(e);
        }
    }

    async checkOnOffState() {
        try {  
            const powerState = await this._synoClient.getPowerState();

            this.homey.app.log(`[Device] ${this.getName()} - checkOnOffState`, powerState);

            this.loginFailed = false;

            if(powerState && powerState.status === 200) {
                await this.setValue('onoff', true);
                await this.setValue('onoff_override', true);
                await this.unsetWarning();
            } else {
                await this.setValue('onoff', false);
                await this.setValue('onoff_override', false);
            }

            await this.checkRebootState();
        } catch (e) {
            this.homey.app.log(`[Device] ${this.getName()} - checkOnOffState - error`, e);

            // A numeric code comes from DSM itself: the NAS is on, but refuses the login
            const loginFailed = !!(e && e.error && typeof e.error.code === 'number');

            if(loginFailed) {
                await this.setValue('onoff', true);
                await this.setValue('onoff_override', true);
                await this.setWarning(this.homey.__("diskstation.login_failed", { code: e.error.code }));
            } else if(e && (e.error && e.error === 498)) {
                await this.setValue('onoff', true);
                await this.setValue('onoff_override', true);
                await this.unsetWarning();
            } else {
                await this.setValue('onoff', false);
                await this.setValue('onoff_override', false);

                // Remove an old login warning, but keep the wake-up warning
                if(this.loginFailed) await this.unsetWarning();
            }

            this.loginFailed = loginFailed;

            await this.checkRebootState();
        }
    }

    async checkRebootState() {
        const settings = this.getSettings();
        const isOn = await this.getCapabilityValue('onoff');
        
        if(isOn && this.getStoreValue('rebooting')) {
            this.homey.app.log(`[Device] ${this.getName()} - checkRebootState - reboot done`);
            this.setStoreValue('rebooting', false);
            
            await this.setAvailable();
            
            await this.clearIntervals();

            if(settings.enable_interval) {
                await this.checkOnOffStateInterval(settings.update_interval);
                await this.setCapabilityValuesInterval(settings.update_interval);
            }

        } else if(!isOn && this.getStoreValue('rebooting')) {
            this.homey.app.log(`[Device] ${this.getName()} - checkRebootState - wakeUp`);
            
            this._synoClient.wakeUp();

        } else if(!this.getStoreValue('rebooting')) {
            await this.setAvailable();
        }
    }

    async checkOnOffStateInterval(update_interval) {
        try {  
            const REFRESH_INTERVAL = 1000 * update_interval;

            this.homey.app.log(`[Device] ${this.getName()} - onOnOffPollInterval =>`, REFRESH_INTERVAL, update_interval);
            this.onOnOffPollInterval = setInterval(this.checkOnOffState.bind(this), REFRESH_INTERVAL);
        } catch (error) {
            this.setUnavailable(error)
            this.homey.app.log(error);
        }
    }

    async setCapabilityValues() {
        this.homey.app.log(`[Device] ${this.getName()} - setCapabilityValues`);

        try { 
            const state = this.getState();
            
            // Don't retry a refused login here, DSM blocks the IP address after too many attempts
            if(!state.onoff || this.loginFailed) {
                return;
            }

            const deviceInfo = await this._synoClient.getInfo();
            const diskUsageInfo = await this._synoClient.getDiskUsage();
            const systemUsageInfo = await this._synoClient.getSystemUsage();

            // Disk and system usage can fail on their own (e.g. missing rights), those values are skipped below
            if(deviceInfo.error) {
                throw new Error(JSON.stringify(deviceInfo.error))
            }

            const {temperature, temperature_warn, uptime, ram} = deviceInfo;
            const disk_usage = await this.setDiskUsage(diskUsageInfo);
            const { cpu_load, ram_load } = await this.setLoad(systemUsageInfo);

            this.homey.app.log(`[Device] ${this.getName()} - deviceInfo =>`, deviceInfo);
            this.homey.app.log(`[Device] ${this.getName()} - diskUsageInfo =>`, diskUsageInfo);
            this.homey.app.log(`[Device] ${this.getName()} - systemUsageInfo =>`, systemUsageInfo);
            
            await this.setValue('alarm_heat', !!temperature_warn);
            await this.setValue('measure_temperature', parseInt(temperature));
            await this.setValue('measure_uptime', parseFloat(hoursMinutes(uptime)));
            await this.setValue('uptime_days', splitTime(uptime, this.homey.__));
            if(disk_usage !== null) await this.setValue('measure_disk_usage', parseInt(disk_usage));
            if(cpu_load !== null) await this.setValue('measure_cpu_usage', parseInt(cpu_load));
            if(ram_load !== null) await this.setValue('measure_ram_usage', parseInt(ram_load));
        } catch (error) {
            this.homey.app.log(`[Device] ${this.getName()} - setCapabilityValues - error`, error);
        }
    }

    async setCapabilityValuesInterval(update_interval) {
        try {  
            const REFRESH_INTERVAL = 1000 * update_interval;

            this.homey.app.log(`[Device] ${this.getName()} - onPollInterval =>`, REFRESH_INTERVAL, update_interval);
            this.onPollInterval = setInterval(this.setCapabilityValues.bind(this), REFRESH_INTERVAL);
        } catch (error) {
            this.setUnavailable(error)
            this.homey.app.log(error);
        }
    }

    async setDiskUsage(data) {
        try {
            const settings = this.getSettings();
            let used = 0;
            let total = 0;

            // DSM returns sizes as strings (e.g. '2060554240'), so convert them to numbers
            // before summing. Otherwise `+=` concatenates the strings and the usage ends up as 0.
            if (settings.version < 6 && Array.isArray(data.volumes)) {
                for (const volume of data.volumes) {
                    used += Number(volume.used) || 0;
                    total += Number(volume.total) || 0;
                }
            } else if (Array.isArray(data.vol_info)) {
                for (const volume of data.vol_info) {
                    used += Number(volume.used_size) || 0;
                    total += Number(volume.total_size) || 0;
                }
            } else {
                return null;
            }

            if (!total) {
                return null;
            }

            const usage = Math.round(used / total * 100);
            this.homey.app.log(`[Device] ${this.getName()} - setDiskUsage`, used, total, usage);

            return usage;
        } catch (error) {
            this.setUnavailable(error)
            this.homey.app.log(error);
        }
    }

    async setLoad(data) {
        try {
            const settings = this.getSettings();
            let cpu_load = 0;
            let ram_load = 0;

            if(data.cpu) {
                if (settings.version >= 6) {
                    cpu_load = data.cpu['other_load'] + data.cpu['system_load'] + data.cpu['user_load'];
                    ram_load = data.memory.real_usage;
                } else {
                    cpu_load = Math.round(data.cpu.user * 100);
                }
            } else {
                cpu_load = null;
                ram_load = null;
            }
           
    
            const usage = {cpu_load, ram_load};
            this.homey.app.log(`[Device] ${this.getName()} - setLoad`, usage);

            return usage;
        } catch (error) {
            this.setUnavailable(error)
            this.homey.app.log(error);
        }
    }

    async setValue(key, value, firstRun = false, delay = 10) {
        this.homey.app.log(`[Device] ${this.getName()} - setValue => ${key} => `, value);

        if (this.hasCapability(key)) {
            const oldVal = await this.getCapabilityValue(key);

            this.homey.app.log(`[Device] ${this.getName()} - setValue - oldValue => ${key} => `, oldVal, value);

            if (delay) {
                await sleep(delay);
            }

            await this.setCapabilityValue(key, value);
        }
    }


    async clearIntervals() {
        this.homey.app.log(`[Device] ${this.getName()} - clearIntervals`);

        await clearInterval(this.onPollInterval);
        await clearInterval(this.onOnOffPollInterval);
    }

    onDeleted() {
        this.clearIntervals();
    }

    // ------------- Capabilities -------------
    async checkCapabilities() {
        const driverManifest = this.driver.manifest;
        let driverCapabilities = driverManifest.capabilities;
        const deviceCapabilities = this.getCapabilities();

        this.homey.app.log(`[Device] ${this.getName()} - checkCapabilities for`, driverManifest.id);
        this.homey.app.log(`[Device] ${this.getName()} - Found capabilities =>`, deviceCapabilities);


        await this.updateCapabilities(driverCapabilities, deviceCapabilities);

        return;
    }

    async updateCapabilities(driverCapabilities, deviceCapabilities) {
        try {
            const newC = driverCapabilities.filter((d) => !deviceCapabilities.includes(d));
            const oldC = deviceCapabilities.filter((d) => !driverCapabilities.includes(d));

            this.homey.app.log(`[Device] ${this.getName()} - Got old capabilities =>`, oldC);
            this.homey.app.log(`[Device] ${this.getName()} - Got new capabilities =>`, newC);

            oldC.forEach((c) => {
                this.homey.app.log(`[Device] ${this.getName()} - updateCapabilities => Remove `, c);
                this.removeCapability(c).catch(e => this.homey.app.log(e));
            });
            await sleep(2000);
            newC.forEach((c) => {
                this.homey.app.log(`[Device] ${this.getName()} - updateCapabilities => Add `, c);
                this.addCapability(c).catch(e => this.homey.app.log(e));
            });
            await sleep(2000);
        } catch (error) {
            this.homey.app.log(error);
        }
    }
}